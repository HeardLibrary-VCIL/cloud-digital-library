import { addCollectionWork } from '@cdl/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  actor,
  addCollection,
  addWork,
  createTestApi,
  expectResponse,
  MISSING_ID,
  type TestApi,
} from './support.js';

interface ProblemBody {
  type: string;
  detail: string;
}
interface Page {
  items: { id: string; featured: boolean }[];
  nextCursor: string | null;
}

let api: TestApi;
const ids: Record<string, string> = {};
beforeAll(async () => {
  api = await createTestApi();
  const mods = (title: string) => ({ titleInfo: [{ title }], originInfo: { dateCreated: '1923' } });
  ids['public'] = await addWork(api.db, 'R-public', mods('Public work'));
  ids['private'] = await addWork(api.db, 'R-private', mods('Private work'), {
    visibility: 'private',
  });
  ids['institution'] = await addWork(api.db, 'R-institution', mods('Institution work'), {
    visibility: 'institution',
  });
  ids['draft'] = await addWork(api.db, 'R-draft', mods('Draft work'), { published: false });
  const shown = await addCollection(api.db, 'shown');
  const unpublished = await addCollection(api.db, 'unpublished', { published: false });
  const staff = await addCollection(api.db, 'staff', { visibility: 'institution' });
  ids['shown'] = shown.id;
  ids['unpublished'] = unpublished.id;
  ids['staff'] = staff.id;
  for (const work of ['public', 'private', 'draft']) {
    await addCollectionWork(api.db, shown.id, ids[work] ?? '', undefined, actor);
    await addCollectionWork(api.db, staff.id, ids[work] ?? '', undefined, actor);
  }
});
afterAll(async () => {
  await api.close();
});

describe('GET /works/{id}', () => {
  it('reads a public work with its record and public collections only', async () => {
    const path = `/works/${ids['public']}`;
    const response = await api.get(path);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await expectResponse(response, path, 200)).toMatchObject({
      id: ids['public'],
      accessionNumber: 'R-public',
      title: 'Public work',
      yearStart: 1923,
      mods: { titleInfo: [{ title: 'Public work' }] },
      collections: [{ id: ids['shown'], slug: 'shown', title: 'Collection shown' }],
    });
  });

  it('answers private, institution, unpublished and missing works alike (404)', async () => {
    const details = [];
    for (const key of ['private', 'institution', 'draft', 'missing']) {
      const id = ids[key] ?? MISSING_ID;
      const body = await expectResponse<ProblemBody>(
        await api.get(`/works/${id}`),
        '/works/{id}',
        404,
      );
      expect(body.type).toBe('urn:cdl:problem:not-found');
      details.push(body.detail.replace(id, '<id>'));
    }
    expect(new Set(details).size).toBe(1);
  });

  it('rejects ids that are not UUIDs', async () => {
    await expectResponse(await api.get('/works/123'), '/works/{id}', 400);
  });
});

describe('collections', () => {
  it('lists only published public collections, counting public works', async () => {
    const body = await expectResponse<{ items: unknown[]; nextCursor: string | null }>(
      await api.get('/collections'),
      '/collections',
      200,
    );
    expect(body).toEqual({
      items: [
        expect.objectContaining({ id: ids['shown'], slug: 'shown', workCount: 1, featured: false }),
      ],
      nextCursor: null,
    });
  });

  it('reads a public collection and hides the others (404)', async () => {
    const path = `/collections/${ids['shown']}`;
    expect(await expectResponse(await api.get(path), path, 200)).toMatchObject({
      slug: 'shown',
      workCount: 1,
      representativeWorkId: null,
    });
    for (const key of ['unpublished', 'staff']) {
      await expectResponse(await api.get(`/collections/${ids[key]}`), '/collections/{id}', 404);
    }
  });

  it('pages collections with cursors', async () => {
    for (const slug of ['more-a', 'more-b']) await addCollection(api.db, slug);
    const first = await expectResponse<{ items: { slug: string }[]; nextCursor: string | null }>(
      await api.get('/collections?limit=2'),
      '/collections',
      200,
    );
    expect(first.items.map((c) => c.slug)).toEqual(['more-a', 'more-b']);
    const second = await expectResponse<{ items: { slug: string }[]; nextCursor: string | null }>(
      await api.get(`/collections?limit=2&cursor=${first.nextCursor ?? ''}`),
      '/collections',
      200,
    );
    expect(second).toEqual({
      items: [expect.objectContaining({ slug: 'shown' })],
      nextCursor: null,
    });
    await expectResponse(await api.get('/collections?cursor=bogus'), '/collections', 400);
  });

  it('gives each collection its card thumbnails (none without public images)', async () => {
    const body = await expectResponse<{ items: { thumbnailFileSetIds: string[] }[] }>(
      await api.get('/collections'),
      '/collections',
      200,
    );
    expect(body.items.map((c) => c.thumbnailFileSetIds)).toEqual([[], [], []]);
  });

  it('reads a public collection by its slug, like by id', async () => {
    const byId = await expectResponse(
      await api.get(`/collections/${ids['shown']}`),
      '/collections/{id}',
      200,
    );
    const response = await api.get('/collections/shown');
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await expectResponse(response, '/collections/{id}', 200)).toEqual(byId);
    for (const slug of ['unpublished', 'staff', 'no-such-collection']) {
      const body = await expectResponse<ProblemBody>(
        await api.get(`/collections/${slug}`),
        '/collections/{id}',
        404,
      );
      expect(body.type).toBe('urn:cdl:problem:not-found');
    }
    for (const bad of ['Not_A_Slug', 'double--hyphen', 'x'.repeat(101)]) {
      await expectResponse(await api.get(`/collections/${bad}`), '/collections/{id}', 400);
    }
  });

  it('lists only featured collections, or only the others, with their own cursors', async () => {
    const starred = await addCollection(api.db, 'starred', { featured: true });
    const featured = await expectResponse<Page>(
      await api.get('/collections?featured=true'),
      '/collections',
      200,
    );
    expect(featured).toEqual({
      items: [expect.objectContaining({ id: starred.id, featured: true })],
      nextCursor: null,
    });
    const others = await expectResponse<Page>(
      await api.get('/collections?featured=false&limit=1'),
      '/collections',
      200,
    );
    expect(others.items.every((c) => !c.featured)).toBe(true);
    const cursor = others.nextCursor ?? '';
    const next = await expectResponse<Page>(
      await api.get(`/collections?featured=false&limit=1&cursor=${cursor}`),
      '/collections',
      200,
    );
    expect(next.items.every((c) => !c.featured && c.id !== others.items[0]?.id)).toBe(true);
    for (const other of ['', 'featured=true&']) {
      const body = await expectResponse<{ type: string }>(
        await api.get(`/collections?${other}cursor=${cursor}`),
        '/collections',
        400,
      );
      expect(body.type).toBe('urn:cdl:problem:bad-request');
    }
    await expectResponse(await api.get('/collections?featured=yes'), '/collections', 400);
  });
});
