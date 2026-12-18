import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  browseScopeOf,
  createCollection,
  createWork,
  MAX_FACET_LIMIT,
  refreshBrowseFacets,
  rowsOf,
  searchWorks,
  updateCollection,
  updateWork,
  type SearchRequest,
  type SearchResult,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';
import { seedSyntheticCorpus, type SyntheticCorpus } from '../src/synthetic.js';

/**
 * Browse facets (ADR 0046): searches without a query read their total and facets from the
 * counts `refreshBrowseFacets` stored, exactly as live counting gives them, and read their hits
 * live.
 */

const actor = { username: 'cataloger' };
/** More distinct subjects than a search may ask for, so stored term facets are cut. */
const EXTRA_SUBJECTS = MAX_FACET_LIMIT + 30;

let t: TestDatabase;
let corpus: SyntheticCorpus;

async function addPublicWork(accessionNumber: string, mods: Record<string, unknown>) {
  const created = await createWork(
    t.db,
    {
      accessionNumber,
      mods: { titleInfo: [{ title: accessionNumber }], ...mods },
      visibility: 'public',
    },
    actor,
  );
  return updateWork(t.db, created.id, 1, { published: true }, actor);
}

beforeAll(async () => {
  t = await createTestDatabase();
  corpus = await seedSyntheticCorpus(t.db, { prefix: 'bf', count: 1200, collections: 4 });
  // Subjects with counts 1 to 3, ties included, past the cut; BCE and long-range dates.
  for (let i = 0; i < EXTRA_SUBJECTS; i += 1) {
    await addPublicWork(`BF-X-${String(i)}`, {
      subject: Array.from({ length: 1 + (i % 3) }, (_, j) => ({
        kind: 'topic',
        value: `Extra ${String(i - j)}`,
      })),
      originInfo: { dateCreated: i % 2 === 0 ? '-0480' : '1700/1950' },
    });
  }
}, 180_000);

afterAll(async () => {
  await t.close();
});

const first = () => corpus.collectionIds[0] ?? '';

/** Browse requests: every sort, page sizes, facet limits, a cursor, one collection. */
function browseRequests(): SearchRequest[] {
  return [
    { limit: 20 },
    { limit: 1, facetLimit: 8 },
    { limit: 5, facetLimit: MAX_FACET_LIMIT },
    { limit: 5, facetLimit: 1, sort: 'recent' },
    { limit: 5, sort: 'date' },
    { limit: 5, sort: '-date' },
    { limit: 5, sort: 'relevance' },
    { limit: 7, filters: { collection: [first()] } },
    { limit: 7, filters: { collection: [first()] }, facetLimit: MAX_FACET_LIMIT, sort: 'date' },
  ];
}

async function searchAll(requests: readonly SearchRequest[]): Promise<SearchResult[]> {
  const results: SearchResult[] = [];
  for (const request of requests) {
    const result = await searchWorks(t.db, request);
    results.push(result);
    // The next page too, from its cursor.
    if (result.next !== null)
      results.push(await searchWorks(t.db, { ...request, after: result.next }));
  }
  return results;
}

describe('browse scopes', () => {
  it('are every public work, or one collection, without a query or another filter', () => {
    expect(browseScopeOf({})).toBe('');
    expect(browseScopeOf({ q: '  ', filters: { subject: [] } })).toBe('');
    expect(browseScopeOf({ filters: { collection: ['c1'] } })).toBe('c1');
    expect(browseScopeOf({ q: 'snow' })).toBeUndefined();
    expect(browseScopeOf({ filters: { collection: ['c1', 'c2'] } })).toBeUndefined();
    expect(browseScopeOf({ filters: { genre: ['maps'] } })).toBeUndefined();
    expect(browseScopeOf({ filters: { year: { from: 1900, to: 1909 } } })).toBeUndefined();
  });
});

describe('refreshBrowseFacets', () => {
  it('stores counts that give every browse the same answer as counting live', async () => {
    const requests = browseRequests();
    const live = await searchAll(requests);
    expect(live[0]?.total).toBe(corpus.publicWorks + EXTRA_SUBJECTS);
    expect(live.find((r) => r.facets.subject.length === MAX_FACET_LIMIT)).toBeDefined();
    expect(live[0]?.facets.year.some((decade) => decade.value === '-480--471')).toBe(true);

    const refresh = await refreshBrowseFacets(t.db);
    // Every public work's scope and the three public collections'.
    expect(refresh).toEqual({ refreshed: true, scopes: 4 });
    expect(await searchAll(requests)).toEqual(live);
  });

  it('keeps term facets to their top values and every collection and decade', async () => {
    const rows = rowsOf<{ facet: string; n: number }>(
      await t.db.execute(sql`select facet, count(*)::int as n from browse_facet_counts
        where scope = '' group by facet order by facet`),
    );
    expect(Object.fromEntries(rows.map((row) => [row.facet, row.n]))).toMatchObject({
      subject: MAX_FACET_LIMIT,
      total: 1,
      // The three public collections (the fourth is private, so documents do not list it).
      collection: 3,
    });
  });

  it('reads hits live and counts from the last refresh', async () => {
    await refreshBrowseFacets(t.db);
    const maps = { limit: 1, filters: { genre: ['maps'] } };
    const before = await searchWorks(t.db, { limit: 1, sort: 'recent' });
    const mapsBefore = await searchWorks(t.db, maps);
    const added = await addPublicWork('BF-NEW', { genre: [{ value: 'maps' }] });
    const stale = await searchWorks(t.db, { limit: 1, sort: 'recent' });
    expect(stale.hits[0]?.id).toBe(added.id);
    expect(stale.total).toBe(before.total);
    // A search with another filter is counted live.
    expect((await searchWorks(t.db, maps)).total).toBe(mapsBefore.total + 1);
    await refreshBrowseFacets(t.db);
    expect((await searchWorks(t.db, { limit: 1 })).total).toBe(before.total + 1);
  });

  it('names collections and drops unlisted ones when a search reads them', async () => {
    await refreshBrowseFacets(t.db);
    const [row] = rowsOf<{ version: number; title: string }>(
      await t.db.execute(sql`select version, title from collections where id = ${first()}::uuid`),
    );
    const renamed = await updateCollection(
      t.db,
      first(),
      row?.version ?? 0,
      { title: 'Renamed collection' },
      actor,
    );
    const facet = (await searchWorks(t.db, { limit: 1 })).facets.collection;
    expect(facet.find((value) => value.value === first())?.label).toBe('Renamed collection');
    await updateCollection(t.db, first(), renamed.version, { published: false }, actor);
    const unlisted = (await searchWorks(t.db, { limit: 1 })).facets.collection;
    expect(unlisted.map((value) => value.value)).not.toContain(first());
    expect(unlisted).toHaveLength(2);
  });

  it('counts a scope it has not refreshed live', async () => {
    await refreshBrowseFacets(t.db);
    const fresh = await createCollection(
      t.db,
      { slug: 'bf-fresh', title: 'Fresh', published: true, visibility: 'public' },
      actor,
    );
    const work = await addPublicWork('BF-FRESH', { genre: [{ value: 'letters' }] });
    await addCollectionWork(t.db, fresh.id, work.id, undefined, actor);
    const result = await searchWorks(t.db, { limit: 5, filters: { collection: [fresh.id] } });
    expect(result.total).toBe(1);
    expect(result.facets.genre).toEqual([{ value: 'letters', label: 'letters', count: 1 }]);
  });

  it('skips a refresh when one that started later already counted', async () => {
    await refreshBrowseFacets(t.db);
    const earlier = new Date(Date.now() - 60_000);
    expect(await refreshBrowseFacets(t.db, { changedBefore: earlier })).toEqual({
      refreshed: false,
      scopes: 0,
    });
    const later = new Date(Date.now() + 60_000);
    expect((await refreshBrowseFacets(t.db, { changedBefore: later })).refreshed).toBe(true);
  });
});

describe('facets: false', () => {
  const empty = {
    subject: [],
    place: [],
    name: [],
    genre: [],
    language: [],
    collection: [],
    type: [],
    year: [],
  };

  it.each([
    ['browsing, counted ahead', { limit: 10 }],
    ['browsing, counted live', { limit: 10, filters: { genre: ['photographs'] } }],
    ['searching', { q: 'mountain', limit: 10 }],
    ['searching by title', { q: 'mountains', limit: 10, sort: 'title' }],
  ] as const)('counts only the total when %s', async (_, request: SearchRequest) => {
    await refreshBrowseFacets(t.db);
    const full = await searchWorks(t.db, request);
    const bare = await searchWorks(t.db, { ...request, facets: false });
    expect(full.total).toBeGreaterThan(0);
    expect(bare).toEqual({ ...full, facets: empty });
  });
});
