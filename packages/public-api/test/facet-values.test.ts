import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_MAX_AGE_SECONDS } from '../src/index.js';
import { addWork, createTestApi, expectResponse, type TestApi } from './support.js';

/** GET /search/facets/{facet}: every value of a facet for a search (the "more" view, ADR 0054). */

interface Page {
  facet: string;
  values: { value: string; label: string; count: number }[];
  total: number;
  nextOffset: number | null;
}
interface ProblemBody {
  type: string;
  errors?: { in: string; pointer: string }[];
}

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
  const topics = (...values: string[]) =>
    values.map((value) => ({ kind: 'topic' as const, value }));
  await addWork(api.db, 'M-1', {
    titleInfo: [{ title: 'Banjo' }],
    typeOfResource: ['three dimensional object'],
    subject: [
      ...topics('Folk (Music)', 'Music'),
      { kind: 'geographic' as const, value: 'Kentucky' },
    ],
  });
  await addWork(api.db, 'M-2', {
    titleInfo: [{ title: 'Folk songs' }],
    typeOfResource: ['sound recording'],
    subject: topics('Folk (Music)', 'music', 'Ballads'),
  });
  for (const n of [3, 4, 5, 6]) {
    await addWork(api.db, `M-${String(n)}`, {
      titleInfo: [{ title: `Jazz record ${String(n)}` }],
      typeOfResource: ['sound recording-musical'],
      subject: topics('Jazz (Music)', 'Music', `Band ${String(n)}`),
    });
  }
});

afterAll(async () => {
  await api.close();
});

const values = async (path: string) =>
  expectResponse<Page>(await api.get(path), '/search/facets/{facet}', 200);

describe('GET /search/facets/{facet}', () => {
  it('lists every value over the keyword matches, most frequent first, cached', async () => {
    const response = await api.get('/search/facets/subject?q=music');
    expect(response.headers.get('cache-control')).toBe(
      `public, max-age=${String(PUBLIC_MAX_AGE_SECONDS)}`,
    );
    const page = await expectResponse<Page>(response, '/search/facets/{facet}', 200);
    expect(page).toMatchObject({ facet: 'subject', total: 8, nextOffset: null });
    expect(page.values.slice(0, 3)).toEqual([
      { value: 'Music', label: 'Music', count: 6 },
      { value: 'Jazz (Music)', label: 'Jazz (Music)', count: 4 },
      { value: 'Folk (Music)', label: 'Folk (Music)', count: 2 },
    ]);
  });

  it('filters by word beginnings, sorts A to Z and pages', async () => {
    expect((await values('/search/facets/subject?q=music&prefix=folk')).values).toEqual([
      { value: 'Folk (Music)', label: 'Folk (Music)', count: 2 },
    ]);
    const first = await values('/search/facets/subject?sort=alpha&limit=3');
    expect(first.values.map((v) => v.value)).toEqual(['Ballads', 'Band 3', 'Band 4']);
    expect(first.nextOffset).toBe(3);
    const next = await values('/search/facets/subject?sort=alpha&limit=3&offset=3');
    expect(next.values.map((v) => v.value)).toEqual(['Band 5', 'Band 6', 'Folk (Music)']);
  });

  it('honours the search’s filters, the type ORed', async () => {
    const page = await values(
      '/search/facets/place?f.type=Object&f.type=Audio&f.subject=folk%20(music)',
    );
    expect(page.values).toEqual([{ value: 'Kentucky', label: 'Kentucky', count: 1 }]);
    // The banjo's subjects; Kentucky is a place.
    expect((await values('/search/facets/subject?f.type=Object')).total).toBe(2);
  });

  it.each([
    ['/search/facets/collection', '/facet'],
    ['/search/facets/subject?sort=recent', '/sort'],
    ['/search/facets/subject?limit=101', '/limit'],
    ['/search/facets/subject?f.type=Sound', '/f.type/0'],
  ])('rejects %s', async (path, pointer) => {
    const body = await expectResponse<ProblemBody>(
      await api.get(path),
      '/search/facets/{facet}',
      400,
    );
    expect(body.type).toBe('urn:cdl:problem:validation');
    expect(body.errors?.[0]?.pointer).toBe(pointer);
  });
});
