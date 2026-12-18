import { workDocuments } from '@cdl/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestApi,
  expectResponse,
  MISSING_ID,
  RECORD,
  USERS,
  type TestApi,
} from './support.js';

interface CollectionBody {
  id: string;
  slug: string;
  title: string;
  version: number;
}

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api.close();
});

const editor = () => api.as(USERS.editor);
const admin = () => api.as(USERS.admin);
const viewer = () => api.as(USERS.viewer);

async function collection(slug: string, extra: Record<string, unknown> = {}) {
  const response = await editor().request('POST', '/collections', {
    body: { slug, title: `Collection ${slug}`, ...extra },
  });
  expect(response.headers.get('etag')).toBe('"1"');
  return expectResponse<CollectionBody>(response, 'POST', '/collections', 201);
}

async function work(accessionNumber: string) {
  return expectResponse<{ id: string }>(
    await editor().request('POST', '/works', { body: { accessionNumber, mods: RECORD } }),
    'POST',
    '/works',
    201,
  );
}

describe('collections', () => {
  it('creates, reads, updates and deletes with If-Match', async () => {
    const created = await collection('api-life', { description: 'About', featured: true });
    expect(created).toMatchObject({
      slug: 'api-life',
      description: 'About',
      featured: true,
      published: false,
      visibility: 'private',
      representativeWorkId: null,
      version: 1,
      createdBy: 'ed',
    });
    const path = `/collections/${created.id}`;
    expect(await expectResponse(await viewer().request('GET', path), 'GET', path, 200)).toEqual(
      created,
    );

    await expectResponse(
      await editor().request('PATCH', path, { body: { title: 'Renamed' } }),
      'PATCH',
      path,
      428,
    );
    const updated = await editor().request('PATCH', path, {
      body: { title: 'Renamed', description: null, published: true, visibility: 'public' },
      headers: { 'if-match': '"1"' },
    });
    expect(updated.headers.get('etag')).toBe('"2"');
    expect(await expectResponse(updated, 'PATCH', path, 200)).toMatchObject({
      title: 'Renamed',
      description: null,
      published: true,
      version: 2,
    });
    await expectResponse(
      await editor().request('PATCH', path, {
        body: { title: 'Stale' },
        headers: { 'if-match': '"1"' },
      }),
      'PATCH',
      path,
      412,
    );

    await expectResponse(
      await editor().request('DELETE', path, { headers: { 'if-match': '"2"' } }),
      'DELETE',
      path,
      403,
    );
    await expectResponse(
      await admin().request('DELETE', path, { headers: { 'if-match': '"2"' } }),
      'DELETE',
      path,
      204,
    );
    await expectResponse(await viewer().request('GET', path), 'GET', path, 404);
  });

  it('answers 409 for a taken slug, 422 for an unknown representative work, 400 for a bad slug', async () => {
    await collection('api-taken');
    await expectResponse(
      await editor().request('POST', '/collections', {
        body: { slug: 'api-taken', title: 'Again' },
      }),
      'POST',
      '/collections',
      409,
    );
    await expectResponse(
      await editor().request('POST', '/collections', {
        body: { slug: 'api-rep', title: 'Rep', representativeWorkId: MISSING_ID },
      }),
      'POST',
      '/collections',
      422,
    );
    await expectResponse(
      await editor().request('POST', '/collections', {
        body: { slug: 'Not A Slug', title: 'Bad' },
      }),
      'POST',
      '/collections',
      400,
    );
  });

  it('lists collections in pages', async () => {
    await collection('api-list-a');
    await collection('api-list-b');
    const first = await expectResponse<{ items: CollectionBody[]; nextCursor: string | null }>(
      await viewer().request('GET', '/collections?limit=1'),
      'GET',
      '/collections',
      200,
    );
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ workCount: 0, thumbnailFileSetIds: [] });
    expect(first.nextCursor).not.toBeNull();
    const second = await expectResponse<{ items: CollectionBody[] }>(
      await viewer().request('GET', `/collections?limit=1&cursor=${first.nextCursor ?? ''}`),
      'GET',
      '/collections',
      200,
    );
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  });
});

describe('membership', () => {
  it('adds (201), keeps or moves (200) and removes (204) members', async () => {
    const shown = await collection('api-members', { published: true, visibility: 'public' });
    const member = await work('api-member');
    const path = `/collections/${shown.id}/works/${member.id}`;

    const added = await expectResponse(await editor().request('PUT', path), 'PUT', path, 201);
    expect(added).toMatchObject({ collectionId: shown.id, workId: member.id, position: 1 });
    expect(
      await expectResponse(await editor().request('PUT', path, { body: {} }), 'PUT', path, 200),
    ).toMatchObject({ position: 1 });
    expect(
      await expectResponse(
        await editor().request('PUT', path, { body: { position: 7 } }),
        'PUT',
        path,
        200,
      ),
    ).toMatchObject({ position: 7 });
    const [doc] = await api.db
      .select()
      .from(workDocuments)
      .where(eq(workDocuments.workId, member.id));
    expect(doc?.facetCollections).toEqual([shown.id]);

    await expectResponse(await viewer().request('PUT', path), 'PUT', path, 403);
    await expectResponse(await editor().request('DELETE', path), 'DELETE', path, 204);
    await expectResponse(await editor().request('DELETE', path), 'DELETE', path, 404);
    const missing = `/collections/${shown.id}/works/${MISSING_ID}`;
    await expectResponse(await editor().request('PUT', missing), 'PUT', missing, 404);
  });
});
