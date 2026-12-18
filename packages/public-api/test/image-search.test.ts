import { fileSets, upsertImageEmbedding, type Database } from '@cdl/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryVectors, SearchVectors } from '../src/query-vectors.js';
import { addWork, createTestApi, expectResponse, type TestApi } from './support.js';

/**
 * GET /search with image results (S14b, ADR 0041; ADR 0052): keyword matches first and counted,
 * then the image-only band, cursors that keep their ranking, no image band for a phrase or an
 * operator, and keyword results when the query cannot be embedded.
 */

interface Results {
  total: number;
  similarTotal: number;
  items: {
    id: string;
    accessionNumber: string;
    band: 'keyword' | 'similar' | null;
    match: {
      keyword: number | null;
      image: number | null;
      imageFileSetId: string | null;
      images: { fileSetId: string; similarity: number; page: number | null }[];
      imageCount: number;
    } | null;
  }[];
  nextCursor: string | null;
  contentSearch: 'on' | 'off' | 'unavailable';
}

const AXIS = 3;
/** A unit vector whose cosine similarity with the query vector is `similarity`. */
function toward(similarity: number, other: number): number[] {
  const v = Array.from({ length: 1024 }, () => 0);
  v[AXIS] = similarity;
  v[other] = Math.sqrt(1 - similarity * similarity);
  return v;
}

/** Fake query vectors: every query points along AXIS, unless the model is "down". */
class FakeVectors implements QueryVectors {
  down = false;
  readonly asked: { q: string; patient: boolean }[] = [];
  vectorsFor(q: string, options: { readonly patient?: boolean } = {}): Promise<SearchVectors> {
    this.asked.push({ q, patient: options.patient === true });
    return Promise.resolve({
      image: this.down
        ? { status: 'unavailable', reason: 'error' }
        : { status: 'on', model: 'nova-mme-1024', vector: toward(1, 0), cached: false },
      transcript: { status: 'off' },
    });
  }
}

let api: TestApi;
const vectors = new FakeVectors();
const ids: Record<string, string> = {};
const images: Record<string, string> = {};
let other = 100;

async function withImage(db: Database, key: string, workId: string, similarity: number, rank = 1) {
  other += 1;
  const sha256 = other.toString(16).padStart(64, '0');
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId,
      role: 'A',
      rank,
      accessionNumber: `${key}-${String(rank)}`,
      mediaKind: 'image',
      status: 'complete',
      sha256,
      pyramidKey: `pyramids/${key}-${String(rank)}.tif`,
      width: 1000,
      height: 1500,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  images[rank === 1 ? key : `${key}/${String(rank)}`] = fileSet.id;
  await upsertImageEmbedding(db, {
    fileSetId: fileSet.id,
    sha256,
    model: 'nova-mme-1024',
    outcome: { embedding: toward(similarity, other) },
  });
}

beforeAll(async () => {
  api = await createTestApi(vectors);
  const add = async (key: string, title: string, similarity: number, options = {}) => {
    ids[key] = await addWork(api.db, key, { titleInfo: [{ title }] }, options);
    await withImage(api.db, key, ids[key], similarity);
  };
  await add('BOOK', 'The wonderful wizard', 0.8);
  // A second page of the book matches too, less closely; a third does not.
  await withImage(api.db, 'BOOK', ids['BOOK'] ?? '', 0.4, 2);
  await withImage(api.db, 'BOOK', ids['BOOK'] ?? '', 0.05, 3);
  await add('LION', 'Lion house', 0.6);
  await add('STATUE', 'Lion statue', 0.1);
  await add('PRIVATE', 'Private album', 0.95, { visibility: 'private' });
});

afterAll(async () => {
  await api.close();
});

const accessions = (body: Results) => body.items.map((item) => item.accessionNumber);

describe('GET /search with image matches', () => {
  it('lists keyword matches first, then the image-only band, and says why each matched', async () => {
    vectors.down = false;
    const response = await api.get('/search?q=lion');
    const body = await expectResponse<Results>(response, '/search', 200);
    expect(body.contentSearch).toBe('on');
    expect(accessions(body)).toEqual(['LION', 'STATUE', 'BOOK']);
    expect(body.items.map((item) => item.band)).toEqual(['keyword', 'keyword', 'similar']);
    expect([body.total, body.similarTotal]).toEqual([2, 1]);
    // Every matching page of the book, nearest first, with its page in the manifest.
    expect(body.items[2]?.match).toEqual({
      keyword: null,
      image: 1,
      imageFileSetId: images['BOOK'],
      images: [
        { fileSetId: images['BOOK'], similarity: expect.closeTo(0.8, 2) as unknown, page: 1 },
        { fileSetId: images['BOOK/2'], similarity: expect.closeTo(0.4, 2) as unknown, page: 2 },
      ],
      imageCount: 2,
      transcript: null,
      moments: [],
      momentCount: 0,
    });
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.get('server-timing')).toMatch(
      /^embed;dur=\d+(\.\d)?, search;dur=\d+(\.\d)?$/,
    );
  });

  it('never shows private works, however near their images are', async () => {
    const body = await expectResponse<Results>(await api.get('/search?q=album'), '/search', 200);
    expect(accessions(body)).not.toContain('PRIVATE');
  });

  it('pages with cursors that keep the fused ranking', async () => {
    const seen: string[] = [];
    let path = '/search?q=lion&limit=1';
    for (let page = 0; page < 5; page += 1) {
      const body = await expectResponse<Results>(await api.get(path), '/search', 200);
      expect(body.contentSearch).toBe('on');
      seen.push(...accessions(body));
      if (body.nextCursor === null) break;
      path = `/search?q=lion&limit=1&cursor=${body.nextCursor}`;
    }
    expect(seen).toEqual(['LION', 'STATUE', 'BOOK']);
    expect(vectors.asked.at(-1)).toEqual({ q: 'lion', patient: true });
  });

  it('never embeds a phrase or an operator: keyword matches only', async () => {
    for (const q of ['"lion"', 'lion -statue', 'lion OR house', 'lion AND house', 'NOT statue']) {
      const before = vectors.asked.length;
      const body = await expectResponse<Results>(
        await api.get(`/search?q=${encodeURIComponent(q)}`),
        '/search',
        200,
      );
      expect(body.contentSearch, q).toBe('off');
      expect(body.similarTotal, q).toBe(0);
      expect(new Set(body.items.map((item) => item.band)), q).toEqual(new Set(['keyword']));
      expect(vectors.asked.length, q).toBe(before);
    }
  });

  it('answers keyword matches, briefly cached, when the query cannot be embedded', async () => {
    vectors.down = true;
    try {
      const response = await api.get('/search?q=lion&limit=1');
      const body = await expectResponse<Results>(response, '/search', 200);
      expect(body.contentSearch).toBe('unavailable');
      expect(accessions(body)).toEqual(['LION']);
      expect(body.items[0]?.match).toBeNull();
      expect(response.headers.get('cache-control')).toBe('public, max-age=10');
      // Its cursor continues keyword only, even once the model is back.
      vectors.down = false;
      const next = await expectResponse<Results>(
        await api.get(`/search?q=lion&limit=5&cursor=${String(body.nextCursor)}`),
        '/search',
        200,
      );
      expect(accessions(next)).toEqual(['STATUE']);
      expect(next.contentSearch).toBe('off');
    } finally {
      vectors.down = false;
    }
  });

  it("answers 503 for a cursor's page whose image matching is unavailable", async () => {
    const first = await expectResponse<Results>(
      await api.get('/search?q=lion&limit=1'),
      '/search',
      200,
    );
    vectors.down = true;
    try {
      const response = await api.get(`/search?q=lion&limit=1&cursor=${String(first.nextCursor)}`);
      const problem = await expectResponse<{ type: string }>(response, '/search', 503);
      expect(problem.type).toBe('urn:cdl:problem:search-unavailable');
      expect(response.headers.get('retry-after')).toBe('5');
      expect(response.headers.get('cache-control')).toBe('no-store');
    } finally {
      vectors.down = false;
    }
  });

  it('does not embed when browsing', async () => {
    const before = vectors.asked.length;
    const body = await expectResponse<Results>(await api.get('/search'), '/search', 200);
    expect(body.contentSearch).toBe('off');
    expect(vectors.asked.length).toBe(before);
  });
});
