import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWork,
  highlightQueryOf,
  parseQuery,
  rebuildStaleDocuments,
  rowsOf,
  searchWorks,
  SEARCH_DOCUMENT_VERSION,
  tsqueryOf,
  updateWork,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * The search analyzer (migration 0021, ADR 0051): `cdl_normalize` at index and query time, the
 * tsquery each list gets from one parse, K1's field hygiene, and the chunked rebuild of the
 * documents an older analyzer built.
 */

const actor = { username: 'cataloger' };
let t: TestDatabase;
const ids: Record<string, string> = {};

const CORPUS: Record<string, ModsRecord> = {
  possessive: { titleInfo: [{ title: "Pike's Peak from Gateway" }] },
  curly: { titleInfo: [{ title: 'Pike’s Peak at dawn' }] },
  plain: {
    titleInfo: [{ title: 'Topaz' }],
    abstract: ['Place: Pikes Peak, El Paso County, Colorado.'],
  },
  wilson: { titleInfo: [{ title: 'Wilson Peak and Pikes Peak compared' }] },
  irish: { titleInfo: [{ title: "Portrait of Georgia O'Keeffe" }] },
  // K1: physicalDescription/note is admin text; extent and form stay searchable.
  audio: {
    titleInfo: [{ title: 'Conference talk' }],
    physicalDescription: {
      extent: ['1 audio cassette'],
      note: ['data rate: 128 kbps; digitized by Susan on 5/4/2006'],
    },
  },
};

async function hits(q: string): Promise<string[]> {
  const result = await searchWorks(t.db, { q, limit: 100, facets: false });
  const byId = Object.fromEntries(Object.entries(ids).map(([key, id]) => [id, key]));
  return result.hits.map((hit) => byId[hit.id] ?? hit.id).sort();
}

async function scalar<T>(statement: ReturnType<typeof sql>): Promise<T> {
  const [row] = rowsOf<{ v: T }>(await t.db.execute(statement));
  return row?.v as T;
}

beforeAll(async () => {
  t = await createTestDatabase();
  for (const [key, mods] of Object.entries(CORPUS)) {
    const work = await createWork(
      t.db,
      { accessionNumber: `AN-${key}`, mods, visibility: 'public' },
      actor,
    );
    await updateWork(t.db, work.id, 1, { published: true }, actor);
    ids[key] = work.id;
  }
});

afterAll(async () => {
  await t.close();
});

describe('cdl_normalize', () => {
  it('folds typographic quotes and drops the possessive apostrophe only', async () => {
    const cases: [string, string][] = [
      ["Pike's Peak", 'Pikes Peak'],
      ['Pike’s Peak', 'Pikes Peak'],
      ['“Pikes Peak”', '"Pikes Peak"'],
      ["PIKE'S", 'PIKES'],
      ["O'Keeffe", "O'Keeffe"],
      ["don't", "don't"],
      ["the miners' camp", "the miners' camp"],
      ["rock 'n' roll", "rock 'n' roll"],
      ["Pike's-head", 'Pikes-head'],
      ["'s", "'s"],
    ];
    for (const [value, normalized] of cases) {
      expect(await scalar(sql`select cdl_normalize(${value}) as v`), value).toBe(normalized);
    }
  });
});

describe('one parse, one analyzer', () => {
  it('builds each CU search’s tsquery from bound terms (internal search-quality report §2.4)', async () => {
    const rows: [string, string][] = [
      ['"Pike\'s Peak" AND "Summit"', "'pike' <-> 'peak' & 'summit'"],
      ['"Pike\'s Peak" - "Wilson Peak"', "'pike' <-> 'peak' & !( 'wilson' <-> 'peak' )"],
      ['"Pike\'s Peak" NOT "Wilson Peak"', "'pike' <-> 'peak' & !( 'wilson' <-> 'peak' )"],
      ['“Pike’s Peak” NOT “Wilson Peak”', "'pike' <-> 'peak' & !( 'wilson' <-> 'peak' )"],
      ['"Pike\'s Peak" OR "Wilson Peak"', "'pike' <-> 'peak' | 'wilson' <-> 'peak'"],
      ["Pike's Peak", "'pike' & ( 'peak':* | 'peak':* )"],
      ['Photographs of “Pikes Peak”', "'photograph' & 'pike' <-> 'peak'"],
      // "a" is a stop word: nothing, and what is ORed with nothing stands alone.
      ['(a OR wonder) NOT cat', "'wonder' & !'cat'"],
    ];
    for (const [q, tsquery] of rows) {
      expect(await scalar(sql`select (${tsqueryOf(parseQuery(q))})::text as v`), q).toBe(tsquery);
    }
    // No input is tsquery syntax.
    expect(await scalar(sql`select (${tsqueryOf(parseQuery("a:* & !b | 'c"))})::text as v`)).toBe(
      "'b' & ( 'c':* | 'c':* )",
    );
  });

  it('matches a possessive phrase in every spelling, in records and queries', async () => {
    const all = ['curly', 'plain', 'possessive', 'wilson'];
    for (const q of [
      '"Pikes Peak"',
      '"Pike\'s Peak"',
      '“Pike’s Peak”',
      "Pike's Peak",
      'pikes peak',
    ]) {
      expect(await hits(q), q).toEqual(all);
    }
  });

  it('excludes with NOT and minus, with or without a space', async () => {
    for (const q of [
      '"Pike\'s Peak" NOT "Wilson Peak"',
      '"Pike\'s Peak" - "Wilson Peak"',
      '"Pike\'s Peak" -"Wilson Peak"',
      '“Pike’s Peak” NOT “Wilson Peak”',
    ]) {
      expect(await hits(q), q).toEqual(['curly', 'plain', 'possessive']);
    }
    expect(await hits('"Pike\'s Peak" OR "Wilson Peak"')).toEqual([
      'curly',
      'plain',
      'possessive',
      'wilson',
    ]);
    expect(await hits('(gateway OR dawn) "pikes peak"')).toEqual(['curly', 'possessive']);
  });

  it("keeps other apostrophes' words apart", async () => {
    expect(await hits("O'Keeffe")).toEqual(['irish']);
    expect(await hits('Keeffe')).toEqual(['irish']);
  });

  it('highlights every word asked for, phrases word by word, never an excluded one', async () => {
    const highlight = (q: string) =>
      scalar<string>(sql`select (${highlightQueryOf(parseQuery(q))})::text as v`);
    expect(await highlight('"Pike\'s Peak" NOT "Wilson Peak"')).toBe("'pike' | 'peak'");
    expect(await highlight('NOT lion')).toBe('');
    const result = await searchWorks(t.db, { q: '"Pikes Peak"', limit: 100, facets: false });
    const topaz = result.hits.find((hit) => hit.id === ids['plain']);
    expect(
      topaz?.snippet?.highlights.map((h) => topaz.snippet?.text.slice(h.start, h.end)),
    ).toEqual(['Pikes', 'Peak']);
  });

  it('echoes the query as it read it', async () => {
    const result = await searchWorks(t.db, {
      q: '“Pike’s Peak” - “Wilson Peak”',
      limit: 1,
      facets: false,
    });
    expect(result.query).toBe('"Pike\'s Peak" NOT "Wilson Peak"');
    expect((await searchWorks(t.db, { limit: 1, facets: false })).query).toBeNull();
  });
});

describe('field hygiene (K1)', () => {
  it('no longer indexes physicalDescription/note, but keeps extent', async () => {
    for (const q of ['rate', 'kbps', 'susan', '2006', 'digitized'])
      expect(await hits(q), q).toEqual([]);
    expect(await hits('cassette')).toEqual(['audio']);
  });
});

describe('rebuildStaleDocuments', () => {
  it('rebuilds what an older analyzer built, in chunks, within a budget', async () => {
    // As 0008 left them: an old document of every work.
    await t.db.execute(sql`update work_documents
      set search = to_tsvector('english', 'stale'), search_version = 0`);
    expect(await hits('topaz')).toEqual([]);

    let clock = 0;
    const chunks: number[] = [];
    const first = await rebuildStaleDocuments(t.db, {
      chunk: 2,
      budgetMs: 2,
      now: () => clock,
      onChunk: (rebuilt) => {
        chunks.push(rebuilt);
        clock += 1;
      },
    });
    expect(first).toEqual({ rebuilt: 4, remaining: 2, elapsedMs: 2 });
    expect(chunks).toEqual([2, 4]);

    const rest = await rebuildStaleDocuments(t.db, { chunk: 4 });
    expect(rest.rebuilt).toBe(2);
    expect(rest.remaining).toBe(0);
    expect(
      await scalar(
        sql`select count(*)::int as v from work_documents where search_version <> ${SEARCH_DOCUMENT_VERSION}`,
      ),
    ).toBe(0);
    expect(await hits('topaz')).toEqual(['plain']);
    expect(await rebuildStaleDocuments(t.db)).toMatchObject({ rebuilt: 0, remaining: 0 });
  });

  it('builds new documents with the current analyzer', async () => {
    const work = await createWork(
      t.db,
      { accessionNumber: 'AN-new', mods: { titleInfo: [{ title: 'New' }] }, visibility: 'public' },
      actor,
    );
    expect(
      await scalar(
        sql`select search_version as v from work_documents where work_id = ${work.id}::uuid`,
      ),
    ).toBe(SEARCH_DOCUMENT_VERSION);
  });
});
