import { addCollectionWork } from '@cdl/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeCursor, PUBLIC_MAX_AGE_SECONDS } from '../src/index.js';
import {
  actor,
  addCollection,
  addWork,
  createTestApi,
  expectResponse,
  type TestApi,
} from './support.js';

interface Hit {
  id: string;
  accessionNumber: string;
  score: number | null;
  collections: { id: string }[];
  creators: string[];
  genres: string[];
  snippet: { text: string; highlights: { start: number; end: number }[] } | null;
}
interface Results {
  total: number;
  sort: string;
  items: Hit[];
  facets: Record<string, { value: string; label: string; count: number }[]>;
  nextCursor: string | null;
}
interface ProblemBody {
  type: string;
  errors?: { in: string; pointer: string }[];
}

let api: TestApi;
let photos: string;
beforeAll(async () => {
  api = await createTestApi();
  const add = (n: number, title: string, extra: Record<string, unknown> = {}, options = {}) =>
    addWork(api.db, `S-${n}`, { titleInfo: [{ title }], ...extra }, options);
  await add(1, 'Flatirons at dawn', {
    name: [{ type: 'personal', namePart: 'Jackson, William Henry', role: ['pht'] }],
    abstract: ['First light on the Flatirons above Boulder.'],
    subject: [{ kind: 'topic', value: 'Mountains' }],
    originInfo: { dateCreated: '1898' },
    language: ['eng'],
  });
  await add(2, 'Chautauqua meadow', {
    typeOfResource: ['sound recording-nonmusical'],
    subject: [
      { kind: 'topic', value: 'Mountains' },
      { kind: 'geographic', value: 'Flatirons (Colo.)' },
    ],
    originInfo: { dateCreated: '1905' },
    language: ['eng', 'und'],
  });
  for (let n = 3; n <= 8; n += 1) {
    await add(n, `Mesa trail view ${n}`, {
      typeOfResource: ['still image'],
      genre: [{ value: 'photographs' }],
      originInfo: { dateCreated: `19${n}0` },
    });
  }
  await add(
    9,
    'Flatirons private',
    { subject: [{ kind: 'topic', value: 'Hidden' }] },
    {
      visibility: 'private',
    },
  );
  await add(
    10,
    'Flatirons draft',
    { subject: [{ kind: 'topic', value: 'Hidden' }] },
    {
      published: false,
    },
  );
  const collection = await addCollection(api.db, 'photos');
  photos = collection.id;
  const [first] = (await expectResponse<Results>(await api.get('/search?q=dawn'), '/search', 200))
    .items;
  await addCollectionWork(api.db, photos, first?.id ?? '', undefined, actor);
});
afterAll(async () => {
  await api.close();
});

async function search(query: string): Promise<Results> {
  return expectResponse<Results>(await api.get(`/search?${query}`), '/search', 200);
}

describe('GET /search', () => {
  it('ranks keyword matches and caches for 60 s at the edge', async () => {
    const response = await api.get('/search?q=flatirons');
    expect(response.headers.get('cache-control')).toBe(`public, max-age=${PUBLIC_MAX_AGE_SECONDS}`);
    expect(response.headers.get('server-timing')).toMatch(/^search;dur=\d+(\.\d)?$/);
    const body = await expectResponse<Results>(response, '/search', 200);
    expect(body.sort).toBe('relevance');
    expect(body.total).toBe(2);
    expect(body.items.map((hit) => hit.accessionNumber)).toEqual(['S-1', 'S-2']);
    expect(body.items[0]?.collections.map((c) => c.id)).toEqual([photos]);
    expect(body.nextCursor).toBeNull();
  });

  it('browses everything public by title with facets over all matches', async () => {
    const body = await search('');
    expect(body.sort).toBe('title');
    expect(body.total).toBe(8);
    expect(body.items.every((hit) => hit.score === null)).toBe(true);
    expect(body.facets['subject']).toEqual([{ value: 'Mountains', label: 'Mountains', count: 2 }]);
    // Geographic subjects are places (ADR 0054).
    expect(body.facets['place']).toEqual([
      { value: 'Flatirons (Colo.)', label: 'Flatirons (Colo.)', count: 1 },
    ]);
    expect(body.facets['type']).toEqual([
      { value: 'Image', label: 'Image', count: 6 },
      { value: 'Audio', label: 'Audio', count: 1 },
    ]);
    expect(body.facets['collection']).toEqual([
      { value: photos, label: 'Collection photos', count: 1 },
    ]);
    expect(body.facets['genre']).toEqual([
      { value: 'photographs', label: 'photographs', count: 6 },
    ]);
    expect(body.facets['year']?.[0]).toEqual({ value: '1890-1899', label: '1890s', count: 1 });
  });

  it('counts only the total with facets=false, for as-you-type refreshes and later pages', async () => {
    for (const query of ['', 'q=mesa', 'q=fla']) {
      const full = await search(query);
      const bare = await search(`${query}&facets=false`);
      expect(bare.total).toBe(full.total);
      expect(bare.items).toEqual(full.items);
      expect(Object.values(bare.facets).every((values) => values.length === 0)).toBe(true);
      expect(Object.keys(bare.facets).sort()).toEqual(Object.keys(full.facets).sort());
    }
    const response = await api.get('/search?facets=no');
    expect((await expectResponse<ProblemBody>(response, '/search', 400)).type).toBe(
      'urn:cdl:problem:validation',
    );
  });

  it('gives hits their creators, genres and a highlighted snippet', async () => {
    const [dawn, meadow] = (await search('q=flatirons')).items;
    expect(dawn?.creators).toEqual(['Jackson, William Henry']);
    const text = 'First light on the Flatirons above Boulder.';
    const start = text.indexOf('Flatirons');
    expect(dawn?.snippet).toEqual({ text, highlights: [{ start, end: start + 9 }] });
    expect(meadow).toMatchObject({ creators: [], genres: [], snippet: null });
    const [mesa] = (await search('q=mesa')).items;
    expect(mesa?.genres).toEqual(['photographs']);
    const browse = (await search('')).items.find((hit) => hit.accessionNumber === 'S-1');
    expect(browse?.snippet).toEqual({ text, highlights: [] });
  });

  it('labels languages with their English names', async () => {
    expect((await search('')).facets['language']).toEqual([
      { value: 'eng', label: 'English', count: 2 },
      { value: 'und', label: 'Undetermined', count: 1 },
    ]);
  });

  it.each([
    ['date', ['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6', 'S-7', 'S-8']],
    ['-date', ['S-8', 'S-7', 'S-6', 'S-5', 'S-4', 'S-3', 'S-2', 'S-1']],
    ['recent', ['S-8', 'S-7', 'S-6', 'S-5', 'S-4', 'S-3', 'S-2', 'S-1']],
  ])('sorts by %s, page by page', async (sort, expected) => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await search(`sort=${sort}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(page.sort).toBe(sort);
      seen.push(...page.items.map((hit) => hit.accessionNumber));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(expected);
  });

  it('matches whole words: a fragment is suggested while typing, not searched (ADR 0053)', async () => {
    expect((await search('q=flati')).total).toBe(0);
    expect((await search('q=flatirons%20da')).total).toBe(0);
    expect((await search('q=flatirons')).items.map((hit) => hit.accessionNumber)).toEqual([
      'S-1',
      'S-2',
    ]);
    expect((await search('q=flatirons%20dawn')).items.map((hit) => hit.accessionNumber)).toEqual([
      'S-1',
    ]);
    const filtered = await search('q=flatirons&f.subject=Mountains');
    expect(filtered.total).toBe(2);
    expect(filtered.facets['subject']?.[0]).toEqual({
      value: 'Mountains',
      label: 'Mountains',
      count: 2,
    });
    expect((await search('q=priv')).total).toBe(0);
    expect((await search('q=%22flatirons%20da%22')).total).toBe(0);
  });

  it('never shows private or unpublished works, nor their facet values', async () => {
    expect((await search('q=private')).total).toBe(0);
    expect((await search('q=draft')).total).toBe(0);
    expect((await search('f.subject=Hidden')).total).toBe(0);
    expect(JSON.stringify((await search('')).facets)).not.toContain('Hidden');
  });

  it('filters by repeated facet values (AND), collection and year range', async () => {
    expect((await search('f.subject=Mountains')).total).toBe(2);
    expect((await search('f.subject=Mountains&f.place=Flatirons%20(Colo.)')).total).toBe(1);
    // Any spelling selects a value; a place is not a subject.
    expect((await search('f.subject=mountains.&f.place=FLATIRONS%20(COLO.)')).total).toBe(1);
    expect((await search('f.subject=Flatirons%20(Colo.)')).total).toBe(0);
    expect((await search(`f.collection=${photos}`)).items.map((h) => h.accessionNumber)).toEqual([
      'S-1',
    ]);
    expect((await search('f.year=1898')).total).toBe(1);
    expect((await search('f.year=1890-1909')).total).toBe(2);
    expect((await search('q=mesa&f.year=1950-1969&f.genre=photographs')).total).toBe(2);
  });

  it('ORs resource types, and counts each as if none were chosen', async () => {
    const audio = await search('f.type=Audio');
    expect(audio.items.map((h) => h.accessionNumber)).toEqual(['S-2']);
    expect(audio.facets['type']).toEqual([
      { value: 'Image', label: 'Image', count: 6 },
      { value: 'Audio', label: 'Audio', count: 1 },
    ]);
    expect((await search('f.type=Audio&f.type=Image')).total).toBe(7);
    const body = await expectResponse<ProblemBody>(
      await api.get('/search?f.type=Sound'),
      '/search',
      400,
    );
    expect(body.errors?.[0]?.pointer).toBe('/f.type/0');
  });

  it.each([
    ['f.year=-', '/f.year'],
    ['f.year=-3641--3650', '/f.year'],
    ['f.year=--3650', '/f.year'],
  ])('rejects the BCE year %s (400 with a pointer to the parameter)', async (query, pointer) => {
    const body = await expectResponse<ProblemBody>(
      await api.get(`/search?${query}`),
      '/search',
      400,
    );
    expect(body.errors).toContainEqual(expect.objectContaining({ in: 'query', pointer }));
  });

  it.each([
    ['f.year=1900-1800', '/f.year'],
    ['f.year=19th', '/f.year'],
    ['f.collection=not-a-uuid', '/f.collection/0'],
    ['limit=101', '/limit'],
    ['sort=newest', '/sort'],
    [`q=${'x'.repeat(501)}`, '/q'],
  ])('rejects %s (400 with a pointer to the parameter)', async (query, pointer) => {
    const response = await api.get(`/search?${query}`);
    const body = await expectResponse<ProblemBody>(response, '/search', 400);
    expect(body.type).toBe('urn:cdl:problem:validation');
    expect(body.errors).toContainEqual(expect.objectContaining({ in: 'query', pointer }));
  });

  it('pages with opaque cursors that only continue the search they came from', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query = `q=mesa%20or%20flatirons&limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await search(query);
      seen.push(...page.items.map((hit) => hit.accessionNumber));
      cursor = page.nextCursor;
    } while (cursor !== null);
    const unpaged = await search('q=mesa%20or%20flatirons&limit=100');
    expect(seen).toEqual(unpaged.items.map((hit) => hit.accessionNumber));
    expect(new Set(seen).size).toBe(8);

    const first = await search('f.genre=photographs&limit=2');
    const next = first.nextCursor ?? '';
    // The same search with another page size or parameter order continues.
    expect((await search(`limit=3&f.genre=photographs&cursor=${next}`)).items).toHaveLength(3);
    for (const other of ['q=mesa', 'f.genre=postcards', 'sort=relevance&f.genre=photographs']) {
      const response = await api.get(`/search?${other}&cursor=${next}`);
      const body = await expectResponse<ProblemBody>(response, '/search', 400);
      expect(body.type).toBe('urn:cdl:problem:bad-request');
    }
    for (const forged of ['garbage', encodeCursor('x', 'k', 'not-a-uuid'), '%7B%7D']) {
      await expectResponse(await api.get(`/search?cursor=${forged}`), '/search', 400);
    }
  });
});

// Live on demo after the Met load test, the decade facet offered BCE decades (`-3650--3641`)
// that f.year then refused (400), so following one could not filter.
describe('GET /search with BCE years', () => {
  let bce: TestApi;
  beforeAll(async () => {
    bce = await createTestApi();
    const add = (n: number, dateCreated: string) =>
      addWork(bce.db, `B-${n}`, {
        titleInfo: [{ title: `Tablet ${n}` }],
        originInfo: { dateCreated },
      });
    await add(1, '-3652/-3641');
    await add(2, '-3500');
    await add(3, '-0010/0005');
    await add(4, '1898');
  });
  afterAll(async () => {
    await bce.close();
  });

  const accessions = async (query: string) =>
    (await expectResponse<Results>(await bce.get(`/search?${query}`), '/search', 200)).items
      .map((hit) => hit.accessionNumber)
      .sort();

  it('filters by the BCE decades its facet offers, and by ranges across year zero', async () => {
    const browse = await expectResponse<Results>(await bce.get('/search'), '/search', 200);
    const decades = browse.facets['year']?.map((decade) => decade.value) ?? [];
    expect(decades.slice(0, 3)).toEqual(['-3660--3651', '-3650--3641', '-3500--3491']);
    for (const decade of decades) {
      expect((await bce.get(`/search?f.year=${decade}`)).status).toBe(200);
    }
    expect(await accessions('f.year=-3650--3641')).toEqual(['B-1']);
    expect(await accessions('f.year=-3500')).toEqual(['B-2']);
    expect(await accessions('f.year=-4000--3000')).toEqual(['B-1', 'B-2']);
    expect(await accessions('f.year=-5-0')).toEqual(['B-3']);
    expect(await accessions('f.year=-20-1900')).toEqual(['B-3', 'B-4']);
  });
});
