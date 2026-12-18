import {
  contentChunks,
  contentEmbeddings,
  fileSetDerivatives,
  fileSets,
  mediaTranscripts,
  refreshSearchSuggestions,
  upsertImageEmbedding,
  vectorLiteral,
  type Database,
} from '@cdl/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  imageQueryVector,
  imageVector,
  speechQueryVector,
  windowVector,
} from '../../../tests/relevance/concepts.js';
import { FIXTURE, fixtureText, type FixtureWork } from '../../../tests/relevance/fixture.js';
import {
  EXPECTED,
  FACET_CHECKS,
  facetCheckPath,
  FACETS_EXPECTED,
  KIT,
  SUGGESTIONS,
  measure,
  measureFacet,
  type FacetMeasure,
  type KitHit,
  type Measures,
} from '../../../tests/relevance/kit.js';
import { embeddingText, type QueryVectors, type SearchVectors } from '../src/query-vectors.js';
import { addWork, createTestApi, expectResponse, type TestApi } from './support.js';

/**
 * The relevance kit (tests/relevance) through GET /search over its PGlite fixture: CU's searches
 * of 2026-11-20 and the kit's transcript searches, each measured over every page and compared
 * with `EXPECTED`, and what typing them suggests (GET /suggest, `SUGGESTIONS`). `KIT_PRINT=1`
 * prints the measures, to update the table on purpose.
 */

/** The query vectors of the kit's concepts, from the text the API would embed. */
class ConceptVectors implements QueryVectors {
  vectorsFor(q: string): Promise<SearchVectors> {
    const text = embeddingText(q);
    if (text === undefined) {
      return Promise.resolve({ image: { status: 'off' }, transcript: { status: 'off' } });
    }
    return Promise.resolve({
      image: {
        status: 'on',
        model: 'nova-mme-1024',
        vector: imageQueryVector(text),
        cached: false,
      },
      transcript: {
        status: 'on',
        model: 'nova-mme-1024',
        vector: speechQueryVector(text),
        cached: false,
      },
    });
  }
}

let api: TestApi;
const texts = new Map<string, string>();
let n = 0;
const sha = () => {
  n += 1;
  return n.toString(16).padStart(64, '0');
};

async function addImage(db: Database, work: FixtureWork, workId: string) {
  if (work.image === undefined) return;
  const sha256 = sha();
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId,
      role: 'A',
      rank: 1,
      accessionNumber: `${work.accession}-01`,
      mediaKind: 'image',
      status: 'complete',
      sha256,
      pyramidKey: `pyramids/${work.accession}-01.tif`,
      width: 1000,
      height: 800,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  await upsertImageEmbedding(db, {
    fileSetId: fileSet.id,
    sha256,
    model: 'nova-mme-1024',
    outcome: { embedding: imageVector(work.image, n) },
  });
}

async function addFilm(db: Database, work: FixtureWork, workId: string) {
  if (work.said === undefined) return;
  const sha256 = sha();
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId,
      role: 'A',
      rank: 1,
      accessionNumber: `${work.accession}-01`,
      mediaKind: 'video',
      status: 'complete',
      sha256,
      durationMs: 600_000,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  await db.insert(fileSetDerivatives).values({
    fileSetId: fileSet.id,
    kind: 'hls',
    key: `media/${fileSet.id}/index.m3u8`,
    durationMs: 600_000,
    status: 'complete',
  });
  const [transcript] = await db
    .insert(mediaTranscripts)
    .values({
      workId,
      fileSetId: fileSet.id,
      language: 'en-US',
      source: 'transcribe',
      status: 'complete',
      mediaSha256: sha256,
      recipe: 'transcribe-v1',
    })
    .returning();
  if (!transcript) throw new Error('no transcript');
  for (const [seq, window] of work.said.entries()) {
    const startMs = seq * 60_000;
    const contentHash = sha();
    const [chunk] = await db
      .insert(contentChunks)
      .values({
        workId,
        fileSetId: fileSet.id,
        transcriptId: transcript.id,
        startMs,
        endMs: startMs + 60_000,
        seq,
        recipe: 'av-60s-v1',
        text: window.text,
        words: window.text
          .split(' ')
          .map((word, i) => [startMs + i * 500, startMs + i * 500 + 400, word, 1] as const),
        contentHash,
      })
      .returning();
    if (!chunk) throw new Error('no chunk');
    await db.insert(contentEmbeddings).values({
      workId,
      fileSetId: fileSet.id,
      chunkId: chunk.id,
      seq,
      kind: 'transcript',
      model: 'nova-mme-1024',
      recipe: 'av-60s-v1',
      contentHash,
      embedding: vectorLiteral(windowVector(window.concepts, n)),
    });
  }
}

beforeAll(async () => {
  api = await createTestApi(new ConceptVectors());
  // Exact nearest neighbours: on 80 nearly orthogonal fake vectors an HNSW graph falls apart into
  // islands, differently on every build, and the kit would measure its recall, not search.
  await api.db.execute(sql`drop index content_embeddings_image_nova_mme_1024_hnsw`);
  await api.db.execute(sql`drop index content_embeddings_transcript_nova_mme_1024_hnsw`);
  for (const work of FIXTURE) {
    const id = await addWork(api.db, work.accession, work.mods);
    texts.set(work.accession, fixtureText(work));
    await addImage(api.db, work, id);
    await addFilm(api.db, work, id);
  }
  await refreshSearchSuggestions(api.db);
}, 120_000);

afterAll(async () => {
  await api.close();
});

interface Page {
  total: number;
  items: KitHit[];
  nextCursor: string | null;
}

/** Every page of a search, as the site asks for the first and the API serves the rest. */
async function searchAll(q: string, subject: string | undefined, limit = 100): Promise<Page> {
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (subject !== undefined) params.set('f.subject', subject);
  const path = `/search?${params.toString()}`;
  const first = await expectResponse<Page>(await api.get(path), '/search', 200);
  const items = [...first.items];
  let cursor = first.nextCursor;
  while (cursor !== null) {
    const next = await expectResponse<Page>(
      await api.get(`${path}&facets=false&cursor=${encodeURIComponent(cursor)}`),
      '/search',
      200,
    );
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  return { total: first.total, items, nextCursor: null };
}

const measured: Record<string, Measures> = {};
const facetsMeasured: Record<string, FacetMeasure> = {};

describe('the search relevance kit', () => {
  it('has a work for every tracked accession and an expectation for every search', () => {
    const accessions = new Set(FIXTURE.map((work) => work.accession));
    expect(accessions.size).toBe(FIXTURE.length);
    for (const query of KIT) {
      for (const accession of query.track ?? []) expect(accessions).toContain(accession);
    }
    expect(Object.keys(EXPECTED).sort()).toEqual(KIT.map((query) => query.id).sort());
  });

  it.each(KIT.map((query) => [query.id, query] as const))('%s', async (id, query) => {
    const { total, items } = await searchAll(query.q, query.subject);
    const judge = query.relevant;
    const result = measure(query, total, items, (hit) =>
      judge !== undefined ? judge.test(texts.get(hit.accessionNumber) ?? '') : false,
    );
    measured[id] = result;
    expect(result).toEqual(EXPECTED[id]);
    // Pages of 7 by cursor list the same works in the same order, across the bands.
    const paged = await searchAll(query.q, query.subject, 7);
    expect(paged.items.map((hit) => hit.accessionNumber)).toEqual(
      items.map((hit) => hit.accessionNumber),
    );
  });

  // S4: what typing CU's searches suggests (ADR 0053), from the fixture's public headings.
  it.each(SUGGESTIONS.map((query) => [query.typed, query] as const))(
    'suggests while typing %s',
    async (_, query) => {
      const path = `/suggest?q=${encodeURIComponent(query.typed)}`;
      const { items } = await expectResponse<{ items: { kind: string; label: string }[] }>(
        await api.get(path),
        '/suggest',
        200,
      );
      const shown = items.map((s) => `${s.kind}: ${s.label}`);
      if (query.first.length === 0) expect(shown).toEqual([]);
      else expect(shown.slice(0, query.first.length)).toEqual(query.first);
    },
  );
  it('has an expectation for every facet check', () => {
    expect(Object.keys(FACETS_EXPECTED).sort()).toEqual(FACET_CHECKS.map((c) => c.id).sort());
  });

  // S3 (ADR 0054): a value in a facet of a search, in the panel or in the "more" dialog.
  it.each(FACET_CHECKS.map((check) => [check.id, check] as const))('%s', async (id, check) => {
    const path = facetCheckPath(check);
    const body = await expectResponse<Parameters<typeof measureFacet>[1]>(
      await api.get(path),
      check.more !== undefined ? '/search/facets/{facet}' : '/search',
      200,
    );
    const result = measureFacet(check, body);
    facetsMeasured[id] = result;
    expect(result).toEqual(FACETS_EXPECTED[id]);
  });

  afterAll(() => {
    if (process.env['KIT_PRINT'] === '1') {
      console.log(JSON.stringify(measured, null, 2));
      console.log(JSON.stringify(facetsMeasured, null, 2));
    }
  });
});
