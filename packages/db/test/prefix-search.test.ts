import type { ModsRecord } from '@cdl/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWork,
  listWorks,
  searchWorks,
  updateWork,
  workFacets,
  type Visibility,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Whole words and prefixes (S4 of the search layer, ADR 0053): public search matches whole words,
 * so a fragment finds nothing there (the site suggests headings while typing instead); the staff
 * works list keeps its search as you type (migration 0008, `searchQuery`), where the last word
 * also matches as a prefix.
 */

const actor = { username: 'cataloger' };

interface Fixture {
  readonly accessionNumber: string;
  readonly mods: ModsRecord;
  readonly visibility?: Visibility;
  readonly published?: boolean;
}

const CORPUS: Record<string, Fixture> = {
  oz: {
    accessionNumber: 'COU-PH-0001',
    mods: {
      titleInfo: [{ nonSort: 'The', title: 'wonderful Wizard of Oz' }],
      name: [{ type: 'personal', namePart: 'Baum, L. Frank' }],
      subject: [{ kind: 'topic', value: 'Fantasy fiction' }],
      genre: [{ value: 'books' }],
    },
  },
  lake: {
    accessionNumber: 'COU-PH-0002',
    mods: {
      titleInfo: [{ title: 'Wonder Lake at dusk' }],
      genre: [{ value: 'photographs' }],
    },
  },
  wonderland: {
    accessionNumber: 'COU-PH-0003',
    mods: {
      titleInfo: [{ title: 'Wonderland mine' }],
      genre: [{ value: 'photographs' }],
    },
  },
  libraries: {
    accessionNumber: 'COU-LB-0001',
    mods: {
      titleInfo: [{ title: "Libraries of the Rockies, O'Brien's survey" }],
      genre: [{ value: 'books' }],
    },
  },
  draft: {
    accessionNumber: 'COU-PH-0004',
    published: false,
    visibility: 'private',
    mods: { titleInfo: [{ title: 'Wonderful draft' }], genre: [{ value: 'books' }] },
  },
};

let t: TestDatabase;
const ids: Record<string, string> = {};
beforeAll(async () => {
  t = await createTestDatabase();
  for (const [key, fixture] of Object.entries(CORPUS)) {
    const created = await createWork(
      t.db,
      {
        accessionNumber: fixture.accessionNumber,
        mods: fixture.mods,
        visibility: fixture.visibility ?? 'public',
      },
      actor,
    );
    await updateWork(t.db, created.id, 1, { published: fixture.published ?? true }, actor);
    ids[key] = created.id;
  }
});
afterAll(async () => {
  await t.close();
});

const keyOf = (id: string) => Object.entries(ids).find(([, value]) => value === id)?.[0];
/** Public hits, best first. */
const publicHits = async (q: string) =>
  (await searchWorks(t.db, { q, limit: 50 })).hits.map((hit) => keyOf(hit.id));
/** Staff list matches, any visibility, sorted. */
const staffHits = async (q: string) =>
  (await listWorks(t.db, { q, limit: 50 })).items.map((work) => keyOf(work.id)).sort();

describe('whole words in public search, the last word as a prefix in the staff list', () => {
  it('finds nothing in public search from a fragment (wond), which the staff list completes', async () => {
    expect(await publicHits('wond')).toEqual([]);
    expect(await staffHits('wond')).toEqual(['draft', 'lake', 'oz', 'wonderland']);
    expect(await publicHits('wo')).toEqual([]);
    expect(await publicHits('W')).toEqual([]);
    expect(await publicHits('oz')).toEqual(['oz']);
  });

  it('matches stemmed whole words, not words that merely start alike', async () => {
    // "wonderful" stems to "wonder", as "Wonder" does; "Wonderland" is another word.
    expect((await publicHits('wonder')).sort()).toEqual(['lake', 'oz']);
    expect(await publicHits('wonderfu')).toEqual([]);
    expect(await staffHits('wonderfu')).toEqual(['draft', 'oz']);
    expect(await publicHits('wonderland')).toEqual(['wonderland']);
    expect(await publicHits('librar')).toEqual([]);
    expect(await publicHits('library')).toEqual(['libraries']);
    expect(await publicHits('libraries')).toEqual(['libraries']);
  });

  it('matches every word whole, the last one too', async () => {
    expect(await publicHits('wonderful wiz')).toEqual([]);
    expect(await staffHits('wonderful wiz')).toEqual(['oz']);
    expect(await publicHits('wonderful wizard')).toEqual(['oz']);
    expect(await publicHits('lake wond')).toEqual([]);
    expect(await publicHits('wizard of')).toEqual(['oz']);
  });

  it('keeps an open phrase as typed, without completing its last word', async () => {
    expect(await publicHits('"wonderful wiz')).toEqual([]);
    expect(await publicHits('"wizard of o')).toEqual([]);
    expect(await publicHits('"wizard of oz')).toEqual(['oz']);
    expect(await publicHits('"wizard of oz"')).toEqual(['oz']);
    expect(await staffHits('"wizard of o')).toEqual(['oz']);
  });

  it('keeps or and exclusions', async () => {
    expect((await publicHits('lake or wonderland')).sort()).toEqual(['lake', 'wonderland']);
    expect(await publicHits('lake or wonderl')).toEqual(['lake']);
    expect(await publicHits('oz -wonderf')).toEqual(['oz']);
    expect(await publicHits('oz -wonderful')).toEqual([]);
    expect((await publicHits('lake or')).sort()).toEqual(['lake']);
  });

  it('matches whole identifiers in public search, prefixes in the staff list', async () => {
    expect(await publicHits('COU-LB-0001')).toEqual(['libraries']);
    expect(await publicHits('cou-lb-0001')).toEqual(['libraries']);
    expect(await publicHits('COU-LB-00')).toEqual([]);
    expect(await staffHits('COU-PH-000')).toEqual(['draft', 'lake', 'oz', 'wonderland']);
  });

  it('treats tsquery syntax and punctuation as text', async () => {
    for (const q of ['!wonderful', '(wonderful', "'wonderful", '&wonderful', 'wonderful:*a']) {
      expect(await publicHits(q), q).toContain('oz');
    }
    for (const q of ['wond:*', 'wond&', 'wond|', 'wond)', "wond'", '!wond', 'wond:*a']) {
      expect(await publicHits(q), q).toEqual([]);
    }
    expect((await publicHits('wonderful!')).sort()).toEqual(['lake', 'oz']);
    expect(await publicHits("o'bri")).toEqual([]);
    expect(await staffHits("o'bri")).toEqual(['libraries']);
    expect(await publicHits("O'Brien's")).toEqual(['libraries']);
    for (const q of [
      ':*',
      "'",
      "''",
      '\\',
      'wo\\nd',
      '"',
      '""',
      '-',
      'or',
      '&',
      '|!():*&',
      "a:b & c | d ! (e) ' f:*A",
      "'); select 1; --",
      '<->',
      'wond <-> oz',
    ]) {
      await expect(searchWorks(t.db, { q, limit: 5 }), q).resolves.toBeDefined();
      await expect(listWorks(t.db, { q, limit: 5 }), q).resolves.toBeDefined();
      await expect(workFacets(t.db, { q }), q).resolves.toBeDefined();
    }
  });

  it('matches nothing for punctuation alone and everything for blank input', async () => {
    expect(await publicHits('&|!')).toEqual([]);
    expect(await publicHits('"the of and"')).toEqual([]);
    const all = Object.keys(CORPUS).filter((key) => key !== 'draft');
    expect((await publicHits('')).sort()).toEqual(all.sort());
    expect((await publicHits('   ')).sort()).toEqual(all.sort());
    expect(await staffHits(' \t ')).toEqual(Object.keys(CORPUS).sort());
  });

  it('counts facets over the same matches', async () => {
    const result = await searchWorks(t.db, { q: 'wonder', limit: 1 });
    expect(result.total).toBe(2);
    expect(result.facets.genre).toEqual([
      { value: 'books', label: 'books', count: 1 },
      { value: 'photographs', label: 'photographs', count: 1 },
    ]);
    expect((await searchWorks(t.db, { q: 'wond', limit: 1 })).total).toBe(0);
    const staff = await workFacets(t.db, { q: 'wond' });
    expect(staff.total).toBe(4);
    expect(staff.facets.genre).toEqual([
      { value: 'books', label: 'books', count: 2 },
      { value: 'photographs', label: 'photographs', count: 2 },
    ]);
    expect(staff.facets.published).toEqual([
      { value: 'true', label: 'Published', count: 3 },
      { value: 'false', label: 'Not published', count: 1 },
    ]);
  });
});
