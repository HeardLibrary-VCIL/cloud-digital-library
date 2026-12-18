import { addCollectionWork, refreshSearchSuggestions, updateWork } from '@cdl/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_MAX_AGE_SECONDS } from '../src/index.js';
import {
  actor,
  addCollection,
  addWork,
  createTestApi,
  expectResponse,
  type TestApi,
} from './support.js';

/**
 * GET /suggest (S4 of the search layer, ADR 0053): anonymous, cached like search, and only ever
 * headings of public works: a private or unpublished work's title, subjects and names are never
 * suggested, also when it was made private after the last refresh.
 */

interface Suggestion {
  kind: string;
  label: string;
  value: string;
  works: number;
  workId: string | null;
}

let api: TestApi;
let jackson = '';
let collectionId = '';
const PRIVATE_TITLES = ['Flatirons secret survey', 'Flatirons unpublished draft'];

beforeAll(async () => {
  api = await createTestApi();
  jackson = await addWork(api.db, 'SG-1', {
    titleInfo: [{ title: 'Flatirons at dawn' }],
    name: [{ type: 'personal', namePart: 'Jackson, William Henry' }],
    subject: [{ kind: 'topic', value: 'Mountains' }],
    genre: [{ value: 'Photographs' }],
  });
  await addWork(api.db, 'SG-2', {
    titleInfo: [{ title: 'Chautauqua meadow' }],
    subject: [
      { kind: 'topic', value: 'Mountains' },
      { kind: 'geographic', value: 'Flatirons (Colo.)' },
    ],
  });
  await addWork(
    api.db,
    'SG-3',
    {
      titleInfo: [{ title: PRIVATE_TITLES[0] ?? '' }],
      subject: [{ kind: 'topic', value: 'Flatirons secret subject' }],
      name: [{ type: 'personal', namePart: 'Flatironsprivate, Ann' }],
    },
    { visibility: 'private' },
  );
  await addWork(
    api.db,
    'SG-4',
    { titleInfo: [{ title: PRIVATE_TITLES[1] ?? '' }] },
    { published: false },
  );
  const collection = await addCollection(api.db, 'flatirons-views');
  collectionId = collection.id;
  await addCollectionWork(api.db, collection.id, jackson, undefined, actor);
  await refreshSearchSuggestions(api.db);
});
afterAll(async () => {
  await api.close();
});

async function suggest(q: string): Promise<Suggestion[]> {
  const path = `/suggest?q=${encodeURIComponent(q)}`;
  return (await expectResponse<{ items: Suggestion[] }>(await api.get(path), '/suggest', 200))
    .items;
}

describe('GET /suggest', () => {
  it('suggests headings of public works with their kind and works, cached for 60 s', async () => {
    const response = await api.get('/suggest?q=flat');
    expect(response.headers.get('cache-control')).toBe(`public, max-age=${PUBLIC_MAX_AGE_SECONDS}`);
    const items = (await expectResponse<{ items: Suggestion[] }>(response, '/suggest', 200)).items;
    // Headings that begin with the text first, then by kind ("Collection flatirons-views" has
    // the word but begins otherwise).
    expect(items.map((s) => [s.kind, s.label, s.works])).toEqual([
      // A geographic subject is a place (ADR 0054).
      ['place', 'Flatirons (Colo.)', 1],
      ['title', 'Flatirons at dawn', 1],
      ['collection', 'Collection flatirons-views', 1],
    ]);
    expect(items[1]?.workId).toBe(jackson);
    expect(items[2]?.value).toBe(collectionId);
    expect(await suggest('jackson, w')).toEqual([
      {
        kind: 'name',
        label: 'Jackson, William Henry',
        value: 'Jackson, William Henry',
        works: 1,
        workId: null,
      },
    ]);
  });

  it("never suggests a private or unpublished work's title, subjects or names", async () => {
    for (const q of ['flat', 'flatirons s', 'flatirons u', 'secret', 'flatironspriv', 'unpub']) {
      const labels = (await suggest(q)).map((s) => s.label);
      for (const hidden of [
        ...PRIVATE_TITLES,
        'Flatirons secret subject',
        'Flatironsprivate, Ann',
      ]) {
        expect(labels, q).not.toContain(hidden);
      }
    }
  });

  it('drops a work made private after the last refresh at once', async () => {
    await updateWork(api.db, jackson, 2, { visibility: 'private' }, actor);
    try {
      expect(await suggest('flatirons at')).toEqual([]);
      expect(await suggest('jackson')).toEqual([]);
      // Its collection lists no public work now either.
      expect((await suggest('flat')).map((s) => s.kind)).toEqual(['place']);
    } finally {
      await updateWork(api.db, jackson, 3, { visibility: 'public' }, actor);
    }
    expect((await suggest('flatirons at')).map((s) => s.label)).toEqual(['Flatirons at dawn']);
  });

  it('suggests nothing for one letter, and refuses a missing or overlong q', async () => {
    expect(await suggest('f')).toEqual([]);
    expect(await suggest('')).toEqual([]);
    for (const path of ['/suggest', `/suggest?q=${'a'.repeat(501)}`]) {
      const problem = await expectResponse<{ type: string }>(await api.get(path), '/suggest', 400);
      expect(problem.type).toBe('urn:cdl:problem:validation');
    }
  });
});
