import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  createCollection,
  createWork,
  getPublicCollection,
  getPublicCollectionBySlug,
  getPublicWork,
  listPublicCollections,
  postgresSearch,
  rowsOf,
  searchWorks,
  snippetOf,
  updateCollection,
  updateWork,
  type Collection,
  type SearchPosition,
  type SearchRequest,
  type Visibility,
  type Work,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'cataloger' };

let t: TestDatabase;
const ids: Record<string, string> = {};
const collections: Record<string, Collection> = {};

interface Fixture {
  readonly mods: ModsRecord;
  readonly visibility?: Visibility;
  readonly published?: boolean;
}

/** A small corpus whose rankings, facets and visibility the tests below assert exactly. */
const CORPUS: Record<string, Fixture> = {
  // "flatirons" in a different weight class in each of these four.
  inTitle: {
    mods: {
      titleInfo: [{ nonSort: 'The', title: 'Flatirons at dawn' }],
      subject: [{ kind: 'topic', value: 'Mountains' }],
      originInfo: { dateCreated: '1898' },
      language: ['eng'],
    },
  },
  inSubject: {
    mods: {
      titleInfo: [{ title: 'Chautauqua meadow' }],
      subject: [
        { kind: 'geographic', value: 'Flatirons (Colo.)' },
        { kind: 'topic', value: 'Mountains' },
      ],
      originInfo: { dateCreated: '1901/1903' },
      language: ['eng'],
    },
  },
  inAbstract: {
    mods: {
      titleInfo: [{ title: 'Boulder from the east' }],
      abstract: ['A view west toward the Flatirons and the foothills.'],
      subject: [{ kind: 'topic', value: 'Cities and towns' }],
      originInfo: { dateCreated: '1925' },
      language: ['eng', 'spa'],
    },
  },
  inNote: {
    mods: {
      titleInfo: [{ title: 'Mesa trail' }],
      note: [{ value: 'Photographer stood south of the Flatirons.' }],
      genre: [{ value: 'photographs' }],
      originInfo: { dateCreated: '19XX' },
    },
  },
  accented: {
    mods: {
      titleInfo: [{ title: 'Cañon City street scene' }],
      name: [{ type: 'personal', namePart: 'Muñoz, José' }],
      genre: [{ value: 'photographs' }],
      originInfo: { dateCreated: '1910' },
      language: ['spa'],
    },
  },
  zebra: {
    mods: {
      titleInfo: [{ nonSort: 'A', title: 'Zebra in the Denver zoo' }],
      genre: [{ value: 'photographs' }],
      originInfo: { dateCreated: '1950/2050' },
    },
  },
  undated: {
    mods: {
      titleInfo: [{ title: '[Untitled view of red rocks]' }],
      // The same name in two roles: hits list it once.
      name: [
        { type: 'personal', namePart: 'Jackson, William Henry', role: ['pht'] },
        { type: 'corporate', namePart: 'Detroit Publishing Co.', role: ['pbl'] },
        { type: 'personal', namePart: 'Jackson, William Henry', role: ['aut'] },
      ],
      subject: [{ kind: 'topic', value: 'Red Rocks Park (Colo.)' }],
    },
  },
  // Never visible: these share every searchable word with the public ones.
  private: {
    visibility: 'private',
    published: true,
    mods: {
      titleInfo: [{ title: 'Flatirons private copy' }],
      subject: [
        { kind: 'topic', value: 'Mountains' },
        { kind: 'topic', value: 'Secret topic' },
      ],
      originInfo: { dateCreated: '1898' },
    },
  },
  institution: {
    visibility: 'institution',
    published: true,
    mods: {
      titleInfo: [{ title: 'Flatirons institution copy' }],
      subject: [{ kind: 'topic', value: 'Secret topic' }],
    },
  },
  unpublished: {
    visibility: 'public',
    published: false,
    mods: {
      titleInfo: [{ title: 'Flatirons draft' }],
      subject: [{ kind: 'topic', value: 'Secret topic' }],
    },
  },
};

const PUBLIC_KEYS = [
  'inTitle',
  'inSubject',
  'inAbstract',
  'inNote',
  'accented',
  'zebra',
  'undated',
];

async function addWork(key: string, fixture: Fixture): Promise<Work> {
  const created = await createWork(
    t.db,
    {
      accessionNumber: `COU-${key}`,
      mods: fixture.mods,
      visibility: fixture.visibility ?? 'public',
    },
    actor,
  );
  const work = await updateWork(
    t.db,
    created.id,
    1,
    { published: fixture.published ?? true },
    actor,
  );
  ids[key] = work.id;
  return work;
}

beforeAll(async () => {
  t = await createTestDatabase();
  for (const [key, fixture] of Object.entries(CORPUS)) await addWork(key, fixture);
  collections['photos'] = await createCollection(
    t.db,
    { slug: 'photos', title: 'Boulder photographs', published: true, visibility: 'public' },
    actor,
  );
  collections['hidden'] = await createCollection(
    t.db,
    { slug: 'hidden', title: 'Hidden collection', published: false, visibility: 'public' },
    actor,
  );
  collections['staff'] = await createCollection(
    t.db,
    { slug: 'staff', title: 'Staff picks', published: true, visibility: 'institution' },
    actor,
  );
  for (const key of ['inTitle', 'inSubject', 'private']) {
    await addCollectionWork(t.db, collections['photos'].id, ids[key] ?? '', undefined, actor);
  }
  for (const key of ['inTitle', 'zebra']) {
    await addCollectionWork(t.db, collections['hidden'].id, ids[key] ?? '', undefined, actor);
    await addCollectionWork(t.db, collections['staff'].id, ids[key] ?? '', undefined, actor);
  }
});
afterAll(async () => {
  await t.close();
});

const search = (request: Partial<SearchRequest>) => searchWorks(t.db, { limit: 50, ...request });
const keysOf = (hits: { id: string }[]) =>
  hits.map((hit) => Object.entries(ids).find(([, id]) => id === hit.id)?.[0]);

describe('ranking', () => {
  it('ranks title over names/subjects over abstract/origin over notes', async () => {
    const result = await search({ q: 'flatirons' });
    expect(result.sort).toBe('relevance');
    expect(keysOf(result.hits)).toEqual(['inTitle', 'inSubject', 'inAbstract', 'inNote']);
    const scores = result.hits.map((hit) => hit.score ?? 0);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(new Set(scores).size).toBe(4);
  });

  it('stems English words and ignores case', async () => {
    expect(keysOf((await search({ q: 'MOUNTAIN' })).hits).sort()).toEqual(
      ['inSubject', 'inTitle'].sort(),
    );
  });

  it('ignores accents in records and queries alike', async () => {
    expect(keysOf((await search({ q: 'canon city' })).hits)).toEqual(['accented']);
    expect(keysOf((await search({ q: 'Cañon' })).hits)).toEqual(['accented']);
    expect(keysOf((await search({ q: 'jose munoz' })).hits)).toEqual(['accented']);
  });

  it('supports phrases, OR and exclusion (websearch syntax)', async () => {
    expect(keysOf((await search({ q: '"red rocks"' })).hits)).toEqual(['undated']);
    expect(keysOf((await search({ q: '"rocks red"' })).hits)).toEqual([]);
    expect(keysOf((await search({ q: 'zebra or canon' })).hits).sort()).toEqual(
      ['accented', 'zebra'].sort(),
    );
    expect(keysOf((await search({ q: 'flatirons -mesa -east' })).hits)).toEqual([
      'inTitle',
      'inSubject',
    ]);
  });

  it('finds a work by its accession number', async () => {
    expect(keysOf((await search({ q: 'COU-accented' })).hits)).toEqual(['accented']);
    expect(keysOf((await search({ q: 'cou-intitle' })).hits)).toEqual(['inTitle']);
  });

  it('weighs a collection title like an abstract', async () => {
    expect(keysOf((await search({ q: 'boulder' })).hits)).toEqual([
      'inAbstract', // title
      'inTitle', // collection title
      'inSubject', // collection title, longer record
    ]);
  });

  it('matches nothing for a query without searchable words', async () => {
    // Quoted, so the last word is not a prefix (it would match "and" and "Andrews").
    const result = await search({ q: '"the of and"' });
    expect(result.total).toBe(0);
    expect(result.hits).toEqual([]);
  });
});

describe('visibility', () => {
  it('returns and counts only published public works', async () => {
    const all = await search({});
    expect(all.total).toBe(PUBLIC_KEYS.length);
    expect(keysOf(all.hits).sort()).toEqual([...PUBLIC_KEYS].sort());
    const flatirons = await search({ q: 'flatirons copy draft' });
    expect(flatirons.total).toBe(0);
    expect((await search({ q: 'secret' })).total).toBe(0);
    expect(all.facets.subject.map((f) => f.value)).not.toContain('Secret topic');
    expect(all.facets.subject).toContainEqual({ value: 'Mountains', label: 'Mountains', count: 2 });
  });

  it('names only published public collections, read fresh at query time', async () => {
    const hit = (await search({ q: 'dawn' })).hits[0];
    expect(hit?.collections).toEqual([
      { id: collections['photos']?.id, slug: 'photos', title: 'Boulder photographs' },
    ]);
    const photos = collections['photos'];
    if (!photos) throw new Error('fixture');
    // A rename only cascades into member documents in S11; reads are fresh before that.
    const renamed = await updateCollection(
      t.db,
      photos.id,
      photos.version,
      { title: 'Renamed' },
      actor,
    );
    try {
      expect((await search({ q: 'dawn' })).hits[0]?.collections[0]?.title).toBe('Renamed');
      const facet = (await search({})).facets.collection;
      expect(facet).toEqual([{ value: photos.id, label: 'Renamed', count: 2 }]);
    } finally {
      await updateCollection(
        t.db,
        photos.id,
        renamed.version,
        { title: 'Boulder photographs' },
        actor,
      );
      collections['photos'] = { ...photos, version: renamed.version + 1 };
    }
  });
});

describe('facets and filters', () => {
  it('counts every facet over all matches', async () => {
    const { facets } = await search({});
    expect(facets.genre).toEqual([{ value: 'photographs', label: 'photographs', count: 3 }]);
    expect(facets.language).toEqual([
      { value: 'eng', label: 'eng', count: 3 },
      { value: 'spa', label: 'spa', count: 2 },
    ]);
    expect(facets.name).toEqual([
      { value: 'Detroit Publishing Co.', label: 'Detroit Publishing Co.', count: 1 },
      { value: 'Jackson, William Henry', label: 'Jackson, William Henry', count: 1 },
      { value: 'Muñoz, José', label: 'Muñoz, José', count: 1 },
    ]);
    expect(facets.subject[0]).toEqual({ value: 'Mountains', label: 'Mountains', count: 2 });
  });

  it('counts decades a work overlaps, leaving out ranges wider than a century', async () => {
    const { facets } = await search({});
    expect(facets.year).toEqual([
      { value: '1890-1899', label: '1890s', count: 1 },
      { value: '1900-1909', label: '1900s', count: 2 },
      { value: '1910-1919', label: '1910s', count: 2 },
      { value: '1920-1929', label: '1920s', count: 2 },
      { value: '1930-1939', label: '1930s', count: 1 },
      { value: '1940-1949', label: '1940s', count: 1 },
      { value: '1950-1959', label: '1950s', count: 1 },
      { value: '1960-1969', label: '1960s', count: 1 },
      { value: '1970-1979', label: '1970s', count: 1 },
      { value: '1980-1989', label: '1980s', count: 1 },
      { value: '1990-1999', label: '1990s', count: 1 },
    ]);
  });

  it('narrows with every selected value (AND), within and across facets', async () => {
    expect(keysOf((await search({ filters: { genre: ['photographs'] } })).hits).sort()).toEqual(
      ['accented', 'inNote', 'zebra'].sort(),
    );
    expect(keysOf((await search({ filters: { language: ['eng', 'spa'] } })).hits)).toEqual([
      'inAbstract',
    ]);
    expect(
      keysOf(
        (await search({ q: 'flatirons', filters: { subject: ['Mountains'], language: ['eng'] } }))
          .hits,
      ),
    ).toEqual(['inTitle', 'inSubject']);
    const photos = collections['photos']?.id ?? '';
    const inCollection = await search({ filters: { collection: [photos] } });
    expect(keysOf(inCollection.hits).sort()).toEqual(['inSubject', 'inTitle'].sort());
    expect(inCollection.facets.subject[0]).toEqual({
      value: 'Mountains',
      label: 'Mountains',
      count: 2,
    });
  });

  it('filters by overlapping year range; undated works never match', async () => {
    const keys = async (from: number, to: number) =>
      keysOf((await search({ filters: { year: { from, to } } })).hits).sort();
    expect(await keys(1900, 1909)).toEqual(['inNote', 'inSubject'].sort());
    expect(await keys(1898, 1898)).toEqual(['inTitle']);
    expect(await keys(2040, 2100)).toEqual(['zebra']);
    expect(await keys(1500, 1600)).toEqual([]);
    expect((await keys(0, 9999)).includes('undated')).toBe(false);
  });

  it('limits term facets', async () => {
    const { facets } = await search({ facetLimit: 1 });
    expect(facets.subject).toHaveLength(1);
    expect(facets.year.length).toBeGreaterThan(1);
  });
});

describe('sorting and cursors', () => {
  it('browses by title without the non-sorting article, accents or leading punctuation', async () => {
    const result = await search({});
    expect(result.sort).toBe('title');
    expect(result.hits.every((hit) => hit.score === null)).toBe(true);
    expect(keysOf(result.hits)).toEqual([
      'inAbstract', // Boulder from the east
      'accented', // Cañon City street scene
      'inSubject', // Chautauqua meadow
      'inTitle', // (The) Flatirons at dawn
      'inNote', // Mesa trail
      'undated', // [Untitled view of red rocks]
      'zebra', // (A) Zebra in the Denver zoo
    ]);
  });

  async function walk(request: Partial<SearchRequest>): Promise<string[]> {
    const seen: string[] = [];
    let after: SearchPosition | undefined;
    for (let pages = 0; pages < 20; pages += 1) {
      const page = await search({ ...request, limit: 2, ...(after ? { after } : {}) });
      seen.push(...page.hits.map((hit) => hit.id));
      if (page.next === null) return seen;
      after = page.next;
    }
    throw new Error('did not finish');
  }

  it('sorts by date: earliest start or latest end first, undated last', async () => {
    expect(keysOf((await search({ sort: 'date' })).hits)).toEqual([
      'inTitle', // 1898
      'inNote', // 19XX: 1900-1999
      'inSubject', // 1901/1903
      'accented', // 1910
      'inAbstract', // 1925
      'zebra', // 1950/2050
      'undated',
    ]);
    expect(keysOf((await search({ sort: '-date' })).hits)).toEqual([
      'zebra', // ends 2050
      'inNote', // 1999
      'inAbstract', // 1925
      'accented', // 1910
      'inSubject', // 1903
      'inTitle', // 1898
      'undated',
    ]);
    const withQuery = await search({ q: 'flatirons', sort: '-date' });
    expect(withQuery.sort).toBe('-date');
    expect(keysOf(withQuery.hits)).toEqual(['inNote', 'inAbstract', 'inSubject', 'inTitle']);
    expect(withQuery.hits.every((hit) => hit.score !== null)).toBe(true);
  });

  it('breaks date ties by title', async () => {
    const tied = await search({ sort: 'date', filters: { year: { from: 1898, to: 1898 } } });
    expect(keysOf(tied.hits)).toEqual(['inTitle']);
    const sameYear: Work[] = [];
    try {
      for (const title of ['Zinc mill', 'Assay office']) {
        sameYear.push(
          await createWork(
            t.db,
            {
              accessionNumber: `COU-tie-${title}`,
              mods: { titleInfo: [{ title }], originInfo: { dateCreated: '1898' } },
              visibility: 'public',
            },
            actor,
          ),
        );
        await updateWork(t.db, sameYear.at(-1)?.id ?? '', 1, { published: true }, actor);
      }
      const titles = (
        await search({ sort: 'date', filters: { year: { from: 1898, to: 1898 } } })
      ).hits.map((hit) => hit.title);
      expect(titles).toEqual(['Assay office', 'The Flatirons at dawn', 'Zinc mill']);
    } finally {
      for (const work of sameYear) {
        await t.db.execute(sql`delete from works where id = ${work.id}::uuid`);
      }
    }
  });

  it('sorts the most recently catalogued first', async () => {
    expect(keysOf((await search({ sort: 'recent' })).hits)).toEqual([...PUBLIC_KEYS].reverse());
  });

  it.each([
    ['title', {}],
    ['relevance', { q: 'flatirons or photographs or mountains' }],
    ['relevance without a query (ties by id)', { sort: 'relevance' as const }],
    ['title with a query', { q: 'flatirons or photographs', sort: 'title' as const }],
    ['date', { sort: 'date' as const }],
    ['-date', { sort: '-date' as const }],
    ['date with a query', { q: 'flatirons or photographs', sort: 'date' as const }],
    ['recent', { sort: 'recent' as const }],
  ])('pages through every hit exactly once in order (%s)', async (_name, request) => {
    const full = await search(request);
    expect(await walk(request)).toEqual(full.hits.map((hit) => hit.id));
    expect(full.hits.length).toBeGreaterThan(2);
  });

  it('is reachable through the SearchPort', async () => {
    const port = postgresSearch(t.db);
    expect((await port.search({ q: 'zebra', limit: 1 })).hits[0]?.accessionNumber).toBe(
      'COU-zebra',
    );
  });
});

describe('hit details', () => {
  it('lists creators and genres in catalogued order, once each', async () => {
    const [rocks] = (await search({ q: '"red rocks"' })).hits;
    expect(rocks?.creators).toEqual(['Jackson, William Henry', 'Detroit Publishing Co.']);
    expect(rocks?.genres).toEqual([]);
    const [canon] = (await search({ q: 'canon' })).hits;
    expect(canon?.creators).toEqual(['Muñoz, José']);
    expect(canon?.genres).toEqual(['photographs']);
  });

  it('highlights the matched words of the abstract', async () => {
    const hits = (await search({ q: 'flatirons' })).hits;
    const inAbstract = hits.find((hit) => hit.id === ids['inAbstract']);
    const text = 'A view west toward the Flatirons and the foothills.';
    const start = text.indexOf('Flatirons');
    expect(inAbstract?.snippet).toEqual({
      text,
      highlights: [{ start, end: start + 'Flatirons'.length }],
    });
    // Stemmed and prefix matches too.
    const typed = (await search({ q: 'foothill' })).hits[0]?.snippet;
    expect(typed?.highlights.map((h) => typed.text.slice(h.start, h.end))).toEqual(['foothills']);
    // No abstract, no snippet, even when the title matches.
    expect(hits.find((hit) => hit.id === ids['inTitle'])?.snippet).toBeNull();
  });

  it('shows the start of the abstract without a query or a match in it', async () => {
    const browse = (await search({})).hits.find((hit) => hit.id === ids['inAbstract']);
    expect(browse?.snippet).toEqual({
      text: 'A view west toward the Flatirons and the foothills.',
      highlights: [],
    });
    const elsewhere = (await search({ q: 'boulder' })).hits.find(
      (hit) => hit.id === ids['inAbstract'],
    );
    expect(elsewhere?.snippet?.highlights).toEqual([]);
  });

  it('marks cut passages with an ellipsis', () => {
    expect(
      snippetOf({
        marked: 'the \uE000Flatirons\uE001 at \uE000dawn\uE001',
        cutStart: true,
        cutEnd: true,
      }),
    ).toEqual({
      text: '…the Flatirons at dawn…',
      highlights: [
        { start: 5, end: 14 },
        { start: 18, end: 22 },
      ],
    });
    expect(snippetOf({ marked: 'no match', cutStart: false, cutEnd: false })).toEqual({
      text: 'no match',
      highlights: [],
    });
  });

  it('cuts a long abstract around the best match', async () => {
    const before = Array.from({ length: 60 }, (_, i) => `alpha${i}`).join(' ');
    const after = Array.from({ length: 60 }, (_, i) => `omega${i}`).join(' ');
    const work = await createWork(
      t.db,
      {
        accessionNumber: 'COU-long',
        mods: {
          titleInfo: [{ title: 'Long abstract' }],
          abstract: [`${before} the quarry \uE000 at Lyons ${after}`],
        },
        visibility: 'public',
      },
      actor,
    );
    try {
      await updateWork(t.db, work.id, 1, { published: true }, actor);
      const snippet = (await search({ q: 'quarry' })).hits[0]?.snippet;
      expect(snippet?.text.startsWith('…')).toBe(true);
      expect(snippet?.text.endsWith('…')).toBe(true);
      expect(snippet?.text).not.toContain('\uE000');
      expect(snippet?.highlights.map((h) => snippet.text.slice(h.start, h.end))).toEqual([
        'quarry',
      ]);
    } finally {
      await t.db.execute(sql`delete from works where id = ${work.id}::uuid`);
    }
  });
});

describe('public reads', () => {
  it('reads a public work and hides every other one', async () => {
    const work = await getPublicWork(t.db, ids['inTitle'] ?? '');
    expect(work).toMatchObject({
      accessionNumber: 'COU-inTitle',
      title: 'The Flatirons at dawn',
      workType: 'image',
      yearStart: 1898,
      yearEnd: 1898,
      profileVersion: '0.1.0',
      mods: CORPUS['inTitle']?.mods,
      collections: [{ slug: 'photos' }],
    });
    expect(work?.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    for (const key of ['private', 'institution', 'unpublished']) {
      expect(await getPublicWork(t.db, ids[key] ?? ''), key).toBeUndefined();
    }
    expect(await getPublicWork(t.db, '01890000-0000-7000-8000-000000000000')).toBeUndefined();
  });

  it('lists and reads only published public collections, counting public members', async () => {
    const page = await listPublicCollections(t.db, { limit: 10 });
    expect(page.items.map((c) => c.slug)).toEqual(['photos']);
    expect(page.items[0]).toMatchObject({ title: 'Boulder photographs', workCount: 2 });
    expect(await getPublicCollection(t.db, collections['hidden']?.id ?? '')).toBeUndefined();
    expect(await getPublicCollection(t.db, collections['staff']?.id ?? '')).toBeUndefined();
  });

  it('shows a representative work only when it is public', async () => {
    const photos = collections['photos'];
    if (!photos) throw new Error('fixture');
    const withPrivate = await updateCollection(
      t.db,
      photos.id,
      photos.version,
      { representativeWorkId: ids['private'] ?? null },
      actor,
    );
    expect((await getPublicCollection(t.db, photos.id))?.representativeWorkId).toBeNull();
    const withPublic = await updateCollection(
      t.db,
      photos.id,
      withPrivate.version,
      { representativeWorkId: ids['inTitle'] ?? null },
      actor,
    );
    collections['photos'] = withPublic;
    expect((await getPublicCollection(t.db, photos.id))?.representativeWorkId).toBe(ids['inTitle']);
  });

  it('paginates collections by title', async () => {
    const extra = [];
    for (const [slug, title] of [
      ['b-coll', 'Alpha'],
      ['c-coll', 'Alpha'],
      ['d-coll', 'Zulu'],
    ] as const) {
      extra.push(
        await createCollection(t.db, { slug, title, published: true, visibility: 'public' }, actor),
      );
    }
    const seen: string[] = [];
    let after: { title: string; id: string } | undefined;
    for (;;) {
      const page = await listPublicCollections(t.db, { limit: 1, ...(after ? { after } : {}) });
      seen.push(...page.items.map((c) => c.title));
      const last = page.items.at(-1);
      if (!page.hasMore || !last) break;
      after = { title: last.title, id: last.id };
    }
    expect(seen).toEqual(['Alpha', 'Alpha', 'Boulder photographs', 'Zulu']);
    expect(extra).toHaveLength(3);
  });
});

describe('collection cards and lookups', () => {
  let fileSets = 0;
  async function addFileSet(
    workId: string,
    rank: number,
    options: { pyramid?: boolean } = {},
  ): Promise<string> {
    fileSets += 1;
    const [row] = rowsOf<{ id: string }>(
      await t.db.execute(sql`
        insert into file_sets (work_id, role, rank, accession_number, width, height, pyramid_key, status)
        values (${workId}::uuid, 'A', ${rank}, ${`FS-${fileSets}`}, 2000, 1500,
          ${options.pyramid === false ? null : `pyramids/fs-${fileSets}.tif`}, 'complete')
        returning id::text as id
      `),
    );
    if (row === undefined) throw new Error('insert returned no row');
    return row.id;
  }

  it('gives thumbnails of public works: the representative first, then members in order', async () => {
    const cards = await createCollection(
      t.db,
      { slug: 'cards', title: 'Cards', published: true, visibility: 'public', featured: true },
      actor,
    );
    const work = (key: string) => ids[key] ?? '';
    const first = await addFileSet(work('inNote'), 1);
    const second = await addFileSet(work('inNote'), 2);
    await t.db.execute(
      sql`update works set representative_file_set_id = ${second}::uuid where id = ${work('inNote')}::uuid`,
    );
    const accented = await addFileSet(work('accented'), 1);
    await addFileSet(work('zebra'), 1, { pyramid: false }); // not displayable: no image
    await addFileSet(work('private'), 1); // never shown
    const undated = await addFileSet(work('undated'), 1);
    const abstract = await addFileSet(work('inAbstract'), 1);
    const later = await addFileSet(work('inSubject'), 1);
    for (const key of ['private', 'zebra', 'accented', 'undated', 'inAbstract', 'inSubject']) {
      await addCollectionWork(t.db, cards.id, work(key), undefined, actor);
    }
    const withRepresentative = await updateCollection(
      t.db,
      cards.id,
      cards.version,
      { representativeWorkId: work('inNote') },
      actor,
    );
    const read = await getPublicCollection(t.db, cards.id);
    // inNote's representative file set; then accented, undated, inAbstract (inSubject is fifth).
    expect(read?.thumbnailFileSetIds).toEqual([second, accented, undated, abstract]);
    expect(read?.thumbnailFileSetIds).not.toContain(first);
    expect(read?.thumbnailFileSetIds).not.toContain(later);

    await updateCollection(
      t.db,
      cards.id,
      withRepresentative.version,
      { representativeWorkId: work('private') },
      actor,
    );
    expect((await getPublicCollection(t.db, cards.id))?.thumbnailFileSetIds).toEqual([
      accented,
      undated,
      abstract,
      later,
    ]);
    const empty = await listPublicCollections(t.db, { limit: 10 });
    expect(empty.items.find((c) => c.slug === 'd-coll')?.thumbnailFileSetIds).toEqual([]);
  });

  it('lists only featured collections, or only the others', async () => {
    const featured = await listPublicCollections(t.db, { featured: true, limit: 10 });
    expect(featured.items.map((c) => c.slug)).toEqual(['cards']);
    const others = await listPublicCollections(t.db, { featured: false, limit: 10 });
    expect(others.items.map((c) => c.slug)).not.toContain('cards');
    expect(others.items.length).toBeGreaterThan(1);
  });

  it('reads a public collection by slug', async () => {
    expect((await getPublicCollectionBySlug(t.db, 'photos'))?.id).toBe(collections['photos']?.id);
    expect(await getPublicCollectionBySlug(t.db, 'hidden')).toBeUndefined();
    expect(await getPublicCollectionBySlug(t.db, 'staff')).toBeUndefined();
    expect(await getPublicCollectionBySlug(t.db, 'no-such-slug')).toBeUndefined();
  });
});
