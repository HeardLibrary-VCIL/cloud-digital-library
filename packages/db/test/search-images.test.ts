import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWork,
  fileSets,
  rowsOf,
  searchWorks,
  updateWork,
  upsertImageEmbedding,
  vectorLiteral,
  type SearchHit,
  type SearchRequest,
  type Visibility,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Search with image results (S14b, ADR 0041; the fusion policy of ADR 0052): keyword matches
 * first and counted, then the works matched only by image in their own band, in one statement,
 * under the same visibility and filters; no image band for a phrase or an operator.
 */

const actor = { username: 'cataloger' };
const MODEL = 'nova-mme-1024';
const AXIS = 7;

/** A unit vector whose cosine similarity with the query (axis AXIS) is `similarity`. */
function toward(similarity: number, other: number, axis = AXIS): number[] {
  const v = Array.from({ length: 1024 }, () => 0);
  v[axis] = similarity;
  v[other] = Math.sqrt(1 - similarity * similarity);
  return v;
}
const QUERY = toward(1, 0);
const FLOOR = 0.3;

let t: TestDatabase;
const ids: Record<string, string> = {};
const images: Record<string, string> = {};
let other = 100;

async function addWork(
  key: string,
  mods: ModsRecord,
  imageSimilarities: readonly number[],
  visibility: Visibility = 'public',
  axis = AXIS,
): Promise<void> {
  const created = await createWork(
    t.db,
    { accessionNumber: `IMG-${key}`, mods, visibility },
    actor,
  );
  await updateWork(t.db, created.id, 1, { published: true }, actor);
  ids[key] = created.id;
  for (const [i, similarity] of imageSimilarities.entries()) {
    other += 1;
    const sha256 = other.toString(16).padStart(64, '0');
    const [fileSet] = await t.db
      .insert(fileSets)
      .values({
        workId: created.id,
        role: 'A',
        rank: i + 1,
        accessionNumber: `IMG-${key}-${String(i + 1)}`,
        mediaKind: 'image',
        status: 'complete',
        sha256,
        pyramidKey: `pyramids/${key}-${String(i)}.tif`,
        width: 1000,
        height: 1500,
      })
      .returning();
    if (!fileSet) throw new Error('no file set');
    images[`${key}/${String(i)}`] = fileSet.id;
    await upsertImageEmbedding(t.db, {
      fileSetId: fileSet.id,
      sha256,
      model: MODEL,
      outcome: { embedding: toward(similarity, other, axis) },
    });
  }
}

beforeAll(async () => {
  t = await createTestDatabase();
  // Two of its pages show a lion, which its record never mentions: found by image only.
  await addWork(
    'book',
    {
      titleInfo: [{ title: 'The wonderful wizard' }],
      genre: [{ value: 'photographs' }],
      originInfo: { dateCreated: '1898' },
    },
    [0.35, 0.9],
  );
  // A lion in the title and in the picture.
  await addWork(
    'both',
    { titleInfo: [{ title: 'Lion and lioness at the lion house' }], originInfo: {} },
    [0.5],
  );
  // A lion in a note only, and a picture of something else.
  await addWork(
    'keyword',
    { titleInfo: [{ title: 'Garden statue' }], note: [{ value: 'Shows a lion.' }] },
    [0.1],
  );
  // The same record twice but for its accession, so tied by keyword; one picture nearer to
  // TWINS, a query of its own (axis 8: no other test's query is near them).
  await addWork('twin-far', { titleInfo: [{ title: 'Twins' }] }, [0.4], 'public', 8);
  await addWork('twin-near', { titleInfo: [{ title: 'Twins' }] }, [0.6], 'public', 8);
  // Neither: an image a little like the query, below the floor.
  await addWork('far', { titleInfo: [{ title: 'Teapot' }] }, [0.25]);
  // The nearest image of all, on a private work.
  await addWork('private', { titleInfo: [{ title: 'Private album' }] }, [0.95], 'private');
});

afterAll(async () => {
  await t.close();
});

const imageQuery = { model: 'nova-mme-1024', vector: QUERY, floor: FLOOR } as const;

async function search(request: Partial<SearchRequest> = {}) {
  return searchWorks(t.db, { q: 'lion', limit: 20, image: imageQuery, ...request });
}

function defined<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}

const keyOf = (hit: SearchHit) => Object.entries(ids).find(([, id]) => id === hit.id)?.[0];

describe('search with image results', () => {
  it('lists the keyword matches first and counts only them, then the image-only band', async () => {
    const result = await search();
    expect(result.contentSearch).toBe('on');
    expect(result.total).toBe(2);
    expect(result.similarTotal).toBe(1);
    expect(result.hits.map(keyOf)).toEqual(['both', 'keyword', 'book']);
    expect(result.hits.map((hit) => hit.band)).toEqual(['keyword', 'keyword', 'similar']);
    const page = (key: string, n: number, similarity: number) => ({
      fileSetId: images[key],
      similarity: expect.closeTo(similarity, 2) as unknown,
      page: n,
    });
    expect(result.hits.map((hit) => hit.match)).toEqual([
      {
        keyword: 1,
        image: 2,
        imageFileSetId: images['both/0'],
        images: [page('both/0', 1, 0.5)],
        imageCount: 1,
        transcript: null,
        moments: [],
        momentCount: 0,
      },
      {
        keyword: 2,
        image: null,
        imageFileSetId: null,
        images: [],
        imageCount: 0,
        transcript: null,
        moments: [],
        momentCount: 0,
      },
      // Every matching page, nearest first, with its page in the manifest.
      {
        keyword: null,
        image: 1,
        imageFileSetId: images['book/1'],
        images: [page('book/1', 2, 0.9), page('book/0', 1, 0.35)],
        imageCount: 2,
        transcript: null,
        moments: [],
        momentCount: 0,
      },
    ]);
    // Keyword hits keep their ts_rank, the nearest image does not lift one above another; the
    // band ranks by its image rank, 1/(60+1).
    const [both, keyword, book] = result.hits.map((hit) => hit.score ?? 0);
    expect(both).toBeGreaterThan(keyword ?? 0);
    expect(book).toBeCloseTo(1 / 61, 6);
    // The facets count the keyword matches only: the book's genre is not there.
    expect(result.facets.genre).toEqual([]);
  });

  it('breaks ties among keyword matches by image rank only', async () => {
    const tied = await search({
      q: 'twins',
      image: { model: 'nova-mme-1024', vector: toward(1, 0, 8), floor: FLOOR },
    });
    expect(tied.hits.map(keyOf)).toEqual(['twin-near', 'twin-far']);
    const scores = tied.hits.map((hit) => hit.score);
    expect(scores[0]).toBe(scores[1]);
  });

  it('pages through the fused order with keyset cursors', async () => {
    const seen: string[] = [];
    let after: SearchRequest['after'];
    for (let page = 0; page < 5; page += 1) {
      const result = await search({ limit: 1, ...(after ? { after } : {}) });
      seen.push(...result.hits.map((hit) => keyOf(hit) ?? '?'));
      if (result.next === null) break;
      after = result.next;
    }
    expect(seen).toEqual(['both', 'keyword', 'book']);
  });

  it('never returns private works, nor images below the floor', async () => {
    const result = await search({ limit: 100 });
    expect(result.hits.map(keyOf)).not.toContain('private');
    expect(result.hits.map(keyOf)).not.toContain('far');
    expect(
      (await search({ image: { model: 'nova-mme-1024', vector: QUERY, floor: 0.2 } })).hits.map(
        keyOf,
      ),
    ).toContain('far');
  });

  it('applies the filters to the image matches too', async () => {
    const photos = await search({ filters: { genre: ['photographs'] } });
    // No record has both: no keyword match, and the picture in its band.
    expect(photos.hits.map(keyOf)).toEqual(['book']);
    expect([photos.total, photos.similarTotal]).toEqual([0, 1]);
    const maps = await search({ filters: { genre: ['maps'] } });
    expect([maps.total, maps.similarTotal]).toEqual([0, 0]);
    const later = await search({ filters: { year: { from: 1900, to: 1910 } } });
    expect(later.hits.map(keyOf)).not.toContain('book');
    const earlier = await search({ filters: { year: { from: 1890, to: 1899 } } });
    expect(earlier.hits.map(keyOf)).toEqual(['book']);
  });

  it('matches no images for a phrase or an operator', async () => {
    // Demo, 2026-10-27: "lion -wizard" still showed the Wizard of Oz, by its picture.
    for (const q of [
      'lion -wizard',
      'lion -teapot',
      '"lion"',
      'lion OR teapot',
      'lion AND house',
    ]) {
      const result = await search({ q });
      expect(result.contentSearch, q).toBe('off');
      expect(result.hits.map(keyOf), q).not.toContain('book');
      expect(result.similarTotal, q).toBe(0);
    }
  });

  it('orders the same matches by the other sorts', async () => {
    // Each band in the sort's order: the keyword matches by title, then the image-only one.
    const result = await search({ sort: 'title' });
    expect(result.total).toBe(2);
    expect(result.hits.map(keyOf)).toEqual(['keyword', 'both', 'book']);
    const seen: string[] = [];
    let after: SearchRequest['after'];
    for (const sort of ['title', 'date', '-date', 'recent'] as const) {
      seen.length = 0;
      after = undefined;
      for (let page = 0; page < 6; page += 1) {
        const next = await search({ sort, limit: 1, ...(after ? { after } : {}) });
        seen.push(...next.hits.map((hit) => keyOf(hit) ?? '?'));
        if (next.next === null) break;
        after = next.next;
      }
      expect(seen.at(-1), sort).toBe('book');
      expect(seen.sort(), sort).toEqual(['book', 'both', 'keyword']);
    }
  });

  it('is keyword search without a query vector or without a query', async () => {
    const keywordOnly = await search({ image: undefined });
    expect(keywordOnly.contentSearch).toBe('off');
    expect(keywordOnly.hits.map(keyOf).sort()).toEqual(['both', 'keyword']);
    expect(keywordOnly.hits.every((hit) => hit.match === null)).toBe(true);
    const browse = await search({ q: '' });
    expect(browse.contentSearch).toBe('off');
    expect(browse.total).toBe(6);
  });
});

describe('search with 3,072-d image rows (migration 0014)', () => {
  it('compares a 3,072-d query with the nova-mme-3072 rows only', async () => {
    // A third page of the book, embedded at 3,072-d only, along axis 9 of the larger space.
    const wide = (similarity: number, other: number) => {
      const v = Array.from({ length: 3072 }, () => 0);
      v[9] = similarity;
      v[other] = Math.sqrt(1 - similarity * similarity);
      return v;
    };
    const sha256 = 'a3'.padStart(64, '0');
    const [fileSet] = await t.db
      .insert(fileSets)
      .values({
        workId: defined(ids['keyword']),
        role: 'A',
        rank: 2,
        accessionNumber: 'IMG-keyword-3072',
        mediaKind: 'image',
        status: 'complete',
        sha256,
        pyramidKey: 'pyramids/keyword-3072.tif',
        width: 1000,
        height: 1500,
      })
      .returning();
    await upsertImageEmbedding(t.db, {
      fileSetId: defined(fileSet).id,
      sha256,
      model: 'nova-mme-3072',
      outcome: { embedding: wide(0.8, 2000) },
    });
    const result = await search({
      q: 'lion',
      image: { model: 'nova-mme-3072', vector: wide(1, 0), floor: FLOOR },
    });
    expect(result.contentSearch).toBe('on');
    // Only the 3,072-d page matched by image; the 1,024-d rows are not compared.
    const imageHits = result.hits.filter((hit) => hit.match?.image !== null);
    expect(imageHits.map((hit) => [keyOf(hit), hit.match?.imageFileSetId])).toEqual([
      ['keyword', defined(fileSet).id],
    ]);
    await expect(
      search({ image: { model: 'nova-mme-3072', vector: QUERY, floor: FLOOR } }),
    ).rejects.toThrow(/needs 3072 dimensions/);
  });
});

describe('nearest_public_image_matches (migration 0015)', () => {
  it('returns every public image nearest first, filtered before the limit', async () => {
    const rows = rowsOf<{ work_id: string; file_set_id: string }>(
      await t.db.execute(
        sql`select work_id, file_set_id from nearest_public_image_matches(
          ${vectorLiteral(QUERY)}::halfvec(1024), 100, '{}'::jsonb)`,
      ),
    );
    // The twins' images, at right angles to the query, come last.
    expect(rows).toHaveLength(7);
    expect(rows.slice(0, 5).map((row) => row.file_set_id)).toEqual([
      images['book/1'],
      images['both/0'],
      images['book/0'],
      images['far/0'],
      images['keyword/0'],
    ]);
    const filtered = rowsOf<{ work_id: string }>(
      await t.db.execute(
        sql`select work_id from nearest_public_image_matches(
          ${vectorLiteral(QUERY)}::halfvec(1024), 1, ${JSON.stringify({ genre: ['photographs'], year: { from: 1890, to: 1899 } })}::jsonb)`,
      ),
    );
    expect(filtered).toEqual([{ work_id: ids['book'] }]);
  });

  it('keeps filter values out of the statement text', async () => {
    const hostile = "x'] OR true) --";
    const [conditions] = rowsOf<{ c: string }>(
      await t.db.execute(
        sql`select image_search_filter_conditions(${JSON.stringify({ genre: [hostile], year: { from: 1890, to: 1899 } })}::jsonb) as c`,
      ),
    );
    // Genres are compared by key (facet_key, 0023): the value folded to lowercase.
    expect(conditions?.c).toBe(
      ` AND d.facet_genres @> '{"x''] or true) --"}'::text[]` +
        ' AND (d.year_start IS NOT NULL OR d.year_end IS NOT NULL)' +
        ` AND coalesce(d.year_start, '1899'::int) <= '1899'::int` +
        ` AND coalesce(d.year_end, '1890'::int) >= '1890'::int`,
    );
    const rows = await t.db.execute(
      sql`select work_id from nearest_public_image_matches(
        ${vectorLiteral(QUERY)}::halfvec(1024), 100, ${JSON.stringify({ subject: [hostile] })}::jsonb)`,
    );
    expect(rowsOf(rows)).toEqual([]);
    await expect(
      t.db.execute(
        sql`select image_search_filter_conditions('{"year": {"from": "1; drop table works", "to": 1}}'::jsonb)`,
      ),
    ).rejects.toThrow();
  });

  it('runs with iterative scans, ef_search 800 and no sequential scans, and replaces nearest_public_image_works', async () => {
    const configs = rowsOf<{ proname: string; proconfig: unknown }>(
      await t.db.execute(
        sql`select proname, proconfig from pg_proc
          where proname in ('nearest_public_image_matches', 'nearest_public_image_matches_3072',
            'nearest_public_image_works') order by proname`,
      ),
    );
    expect(configs.map((row) => row.proname)).toEqual([
      'nearest_public_image_matches',
      'nearest_public_image_matches_3072',
    ]);
    for (const { proconfig } of configs) {
      expect(String(proconfig)).toContain('hnsw.iterative_scan=relaxed_order');
      expect(String(proconfig)).toContain('hnsw.ef_search=800');
      expect(String(proconfig)).toContain('enable_seqscan=off');
    }
  });
});
