import { outbox, workDocuments } from '@cdl/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES } from '../src/index.js';
import {
  createTestApi,
  expectResponse,
  MISSING_ID,
  RECORD,
  USERS,
  type TestApi,
} from './support.js';

interface WorkBody {
  id: string;
  version: number;
  accessionNumber: string;
  mods: unknown;
  createdBy: string;
  updatedBy: string;
}
interface ProblemBody {
  type: string;
  status: number;
  detail?: string;
  errors?: { in: string; pointer: string; message: string }[];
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

async function create(accessionNumber: string): Promise<WorkBody> {
  return expectResponse<WorkBody>(
    await editor().request('POST', '/works', { body: { accessionNumber, mods: RECORD } }),
    'POST',
    '/works',
    201,
  );
}

describe('POST /works', () => {
  it('creates version 1 with ETag, Location, revision, document and outbox event', async () => {
    const response = await editor().request('POST', '/works', {
      body: {
        accessionNumber: 'api-create',
        mods: RECORD,
        visibility: 'public',
        behavior: 'paged',
      },
    });
    expect(response.headers.get('etag')).toBe('"1"');
    const work = await expectResponse<WorkBody>(response, 'POST', '/works', 201);
    expect(response.headers.get('location')).toBe(`/api/admin/v1/works/${work.id}`);
    expect(work).toMatchObject({
      accessionNumber: 'api-create',
      version: 1,
      mods: RECORD,
      visibility: 'public',
      behavior: 'paged',
      workType: 'image',
      published: false,
      yearStart: 1898,
      yearEnd: 1898,
      createdBy: 'ed',
      updatedBy: 'ed',
    });
    const [doc] = await api.db
      .select()
      .from(workDocuments)
      .where(eq(workDocuments.workId, work.id));
    expect(doc?.doc).toMatchObject({ title: 'Flatirons from Chautauqua', version: 1 });
    const events = await api.db.select().from(outbox).where(eq(outbox.aggregateId, work.id));
    expect(events.map((e) => e.payload)).toEqual([
      { id: work.id, version: 1, change: 'created', actor: 'ed' },
    ]);
  });

  it('rejects records that break the MODS profile with JSON pointers to each problem', async () => {
    const body = await expectResponse<ProblemBody>(
      await editor().request('POST', '/works', {
        body: {
          accessionNumber: 'api-invalid',
          mods: { titleInfo: [{ type: 'alternative', title: ' padded ' }] },
        },
      }),
      'POST',
      '/works',
      400,
    );
    expect(body.type).toBe('urn:cdl:problem:validation');
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ in: 'body', pointer: '/mods/titleInfo/0/title' }),
        expect.objectContaining({ in: 'body', pointer: '/mods/titleInfo' }),
      ]),
    );
  });

  it.each([
    ['an unknown field', { accessionNumber: 'x', mods: RECORD, published: true }],
    ['a missing record', { accessionNumber: 'x' }],
    ['a multi-line accession number', { accessionNumber: 'a\nb', mods: RECORD }],
    ['an unknown visibility', { accessionNumber: 'x', mods: RECORD, visibility: 'secret' }],
  ])('rejects %s', async (_name, payload) => {
    await expectResponse(
      await editor().request('POST', '/works', { body: payload }),
      'POST',
      '/works',
      400,
    );
  });

  it('rejects malformed JSON and oversized bodies', async () => {
    const malformed = await expectResponse<ProblemBody>(
      await editor().request('POST', '/works', {
        rawBody: '{"accessionNumber":',
        headers: { 'content-type': 'application/json' },
      }),
      'POST',
      '/works',
      400,
    );
    expect(malformed.type).toMatch(/bad-request|validation/);
    await expectResponse(
      await editor().request('POST', '/works', {
        rawBody: JSON.stringify({ accessionNumber: 'big', pad: 'x'.repeat(MAX_BODY_BYTES) }),
        headers: { 'content-type': 'application/json' },
      }),
      'POST',
      '/works',
      413,
    );
  });

  it('answers 409 for a duplicate accession number', async () => {
    await create('api-dup');
    const body = await expectResponse<ProblemBody>(
      await editor().request('POST', '/works', {
        body: { accessionNumber: 'api-dup', mods: RECORD },
      }),
      'POST',
      '/works',
      409,
    );
    expect(body.detail).toMatch(/api-dup/);
  });
});

describe('GET /works/{id}', () => {
  it('returns the work with its ETag to viewers, 404 for an unknown id, 400 for a bad id', async () => {
    const created = await create('api-get');
    const response = await viewer().request('GET', `/works/${created.id}`);
    expect(response.headers.get('etag')).toBe('"1"');
    expect(await expectResponse(response, 'GET', `/works/${created.id}`, 200)).toEqual(created);
    await expectResponse(
      await viewer().request('GET', `/works/${MISSING_ID}`),
      'GET',
      `/works/${MISSING_ID}`,
      404,
    );
    const bad = await expectResponse<ProblemBody>(
      await viewer().request('GET', '/works/not-a-uuid'),
      'GET',
      '/works/not-a-uuid',
      400,
    );
    expect(bad.errors?.[0]).toMatchObject({ in: 'path', pointer: '/id' });
  });
});

describe('PATCH /works/{id}', () => {
  it('needs If-Match: 428 without, 412 when stale (with the current ETag), 200 when current', async () => {
    const work = await create('api-patch');
    const path = `/works/${work.id}`;
    const change = { body: { visibility: 'institution' } };

    const missing = await expectResponse<ProblemBody>(
      await editor().request('PATCH', path, change),
      'PATCH',
      path,
      428,
    );
    expect(missing.type).toBe('urn:cdl:problem:precondition-required');

    const ok = await editor().request('PATCH', path, { ...change, headers: { 'if-match': '"1"' } });
    expect(ok.headers.get('etag')).toBe('"2"');
    expect(await expectResponse(ok, 'PATCH', path, 200)).toMatchObject({
      version: 2,
      visibility: 'institution',
      createdBy: 'ed',
      updatedBy: 'ed',
    });

    for (const stale of ['"1"', 'W/"2"', '2', '"x"']) {
      const response = await admin().request('PATCH', path, {
        body: { visibility: 'public' },
        headers: { 'if-match': stale },
      });
      expect(response.headers.get('etag'), stale).toBe('"2"');
      const body = await expectResponse<ProblemBody>(response, 'PATCH', path, 412);
      expect(body.type).toBe('urn:cdl:problem:precondition-failed');
    }
    expect(
      await expectResponse(await viewer().request('GET', path), 'GET', path, 200),
    ).toMatchObject({ version: 2, visibility: 'institution' });
  });

  it('publishes and unpublishes, which makes the work public only together with visibility', async () => {
    const work = await create('api-publish');
    const path = `/works/${work.id}`;
    const isPublic = async () => {
      const [doc] = await api.db
        .select({ isPublic: workDocuments.isPublic })
        .from(workDocuments)
        .where(eq(workDocuments.workId, work.id));
      return doc?.isPublic;
    };
    const patch = async (body: Record<string, unknown>, version: number) =>
      expectResponse(
        await editor().request('PATCH', path, { body, headers: { 'if-match': `"${version}"` } }),
        'PATCH',
        path,
        200,
      );
    expect(await patch({ published: true }, 1)).toMatchObject({ published: true, version: 2 });
    expect(await isPublic()).toBe(false);
    await patch({ visibility: 'public' }, 2);
    expect(await isPublic()).toBe(true);
    expect(await patch({ published: false }, 3)).toMatchObject({ published: false });
    expect(await isPublic()).toBe(false);
  });

  it('replaces the record and records a revision for each version', async () => {
    const work = await create('api-revise');
    const path = `/works/${work.id}`;
    const mods = { titleInfo: [{ title: 'Second title' }] };
    await expectResponse(
      await editor().request('PATCH', path, { body: { mods }, headers: { 'if-match': '"1"' } }),
      'PATCH',
      path,
      200,
    );
    await expectResponse(
      await admin().request('PATCH', path, {
        body: { accessionNumber: 'api-revised' },
        headers: { 'if-match': '"2"' },
      }),
      'PATCH',
      path,
      200,
    );

    const revisions = `${path}/revisions`;
    const page1 = await expectResponse<{
      items: { version: number; createdBy: string; snapshot: Record<string, unknown> }[];
      nextCursor: string | null;
    }>(await viewer().request('GET', `${revisions}?limit=2`), 'GET', `${revisions}?limit=2`, 200);
    expect(page1.items.map((r) => [r.version, r.createdBy])).toEqual([
      [3, 'ada'],
      [2, 'ed'],
    ]);
    expect(page1.items[1]?.snapshot).toMatchObject({ mods, accessionNumber: 'api-revise' });
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = await expectResponse<{ items: { version: number }[]; nextCursor: null }>(
      await viewer().request('GET', `${revisions}?cursor=${page1.nextCursor ?? ''}`),
      'GET',
      revisions,
      200,
    );
    expect(page2).toMatchObject({ items: [{ version: 1 }], nextCursor: null });
  });

  it('rejects an empty patch and answers 409 for a taken accession number', async () => {
    await create('api-taken');
    const work = await create('api-other');
    const path = `/works/${work.id}`;
    await expectResponse(
      await editor().request('PATCH', path, { body: {}, headers: { 'if-match': '"1"' } }),
      'PATCH',
      path,
      400,
    );
    await expectResponse(
      await editor().request('PATCH', path, {
        body: { accessionNumber: 'api-taken' },
        headers: { 'if-match': '"1"' },
      }),
      'PATCH',
      path,
      409,
    );
  });
});

describe('DELETE /works/{id}', () => {
  it('is admin-only, needs the current If-Match, and removes the work', async () => {
    const work = await create('api-delete');
    const path = `/works/${work.id}`;
    await expectResponse(
      await editor().request('DELETE', path, { headers: { 'if-match': '"1"' } }),
      'DELETE',
      path,
      403,
    );
    await expectResponse(await admin().request('DELETE', path), 'DELETE', path, 428);
    await expectResponse(
      await admin().request('DELETE', path, { headers: { 'if-match': '"2"' } }),
      'DELETE',
      path,
      412,
    );
    await expectResponse(
      await admin().request('DELETE', path, { headers: { 'if-match': '"1"' } }),
      'DELETE',
      path,
      204,
    );
    await expectResponse(await viewer().request('GET', path), 'GET', path, 404);
    await expectResponse(
      await admin().request('DELETE', path, { headers: { 'if-match': '"1"' } }),
      'DELETE',
      path,
      404,
    );
  });
});

describe('GET /works', () => {
  it('pages through works with opaque cursors and rejects forged ones', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const path = `/works?limit=3${cursor !== null ? `&cursor=${cursor}` : ''}`;
      const page: { items: { id: string; title: string }[]; nextCursor: string | null } =
        await expectResponse(await viewer().request('GET', path), 'GET', path, 200);
      seen.push(...page.items.map((w) => w.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen.length).toBeGreaterThan(3);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual(seen);

    for (const forged of ['nope', Buffer.from('{"k":5}').toString('base64url')]) {
      const body = await expectResponse<ProblemBody>(
        await viewer().request('GET', `/works?cursor=${forged}`),
        'GET',
        '/works',
        400,
      );
      expect(body.type).toBe('urn:cdl:problem:bad-request');
    }
    await expectResponse(await viewer().request('GET', '/works?limit=1000'), 'GET', '/works', 400);
  });
});

describe('GET /works facets', () => {
  interface FacetValue {
    value: string;
    label: string;
    count: number;
  }
  interface FacetPage {
    items: { accessionNumber: string }[];
    nextCursor: string | null;
    total?: number;
    facets?: Record<'visibility' | 'published' | 'collection' | 'genre' | 'year', FacetValue[]>;
  }
  const list = async (query: string) =>
    expectResponse<FacetPage>(
      await viewer().request('GET', `/works?${query}`),
      'GET',
      '/works',
      200,
    );

  it('adds the total and facet counts of every match with facets=true, and filters by each', async () => {
    const record = (title: string, genres: string[], date: string) => ({
      titleInfo: [{ title }],
      ...(genres.length > 0 ? { genre: genres.map((value) => ({ value })) } : {}),
      originInfo: { dateCreated: date },
    });
    const post = async (accessionNumber: string, mods: unknown, visibility: string) =>
      expectResponse<WorkBody>(
        await editor().request('POST', '/works', { body: { accessionNumber, mods, visibility } }),
        'POST',
        '/works',
        201,
      );
    const peak = await post('fct-1', record('Peak', ['photochrom prints'], '1898'), 'public');
    const pass = await post(
      'fct-2',
      record('Pass', ['photochrom prints', 'panoramas'], '1905'),
      'public',
    );
    await post('fct-3', record('Draft', [], '1950'), 'private');
    await editor().request('PATCH', `/works/${peak.id}`, {
      body: { published: true },
      headers: { 'if-match': '"1"' },
    });
    const collection = await expectResponse<{ id: string }>(
      await editor().request('POST', '/collections', { body: { slug: 'fct', title: 'Facets' } }),
      'POST',
      '/collections',
      201,
    );
    await editor().request('PUT', `/collections/${collection.id}/works/${pass.id}`);

    const plain = await list('q=fct-');
    expect(plain.items).toHaveLength(3);
    expect(plain).not.toHaveProperty('facets');
    expect(plain).not.toHaveProperty('total');

    // The last word matches as a prefix (search as you type), in the list and its facets alike.
    const typing = await list('q=fct-%20pa&facets=true');
    expect(typing.items.map((w) => w.accessionNumber)).toEqual(['fct-2']);
    expect(typing.total).toBe(1);
    expect(typing.facets?.genre).toEqual([
      { value: 'panoramas', label: 'panoramas', count: 1 },
      { value: 'photochrom prints', label: 'photochrom prints', count: 1 },
    ]);

    const all = await list('q=fct-&facets=true&limit=1');
    expect(all.items).toHaveLength(1);
    expect(all.total).toBe(3);
    expect(all.facets).toEqual({
      visibility: [
        { value: 'public', label: 'Public', count: 2 },
        { value: 'institution', label: 'Institution', count: 0 },
        { value: 'private', label: 'Private', count: 1 },
      ],
      published: [
        { value: 'true', label: 'Published', count: 1 },
        { value: 'false', label: 'Not published', count: 2 },
      ],
      collection: [{ value: collection.id, label: 'Facets', count: 1 }],
      genre: [
        { value: 'photochrom prints', label: 'photochrom prints', count: 2 },
        { value: 'panoramas', label: 'panoramas', count: 1 },
      ],
      year: [
        { value: '1890-1899', label: '1890s', count: 1 },
        { value: '1900-1909', label: '1900s', count: 1 },
        { value: '1950-1959', label: '1950s', count: 1 },
      ],
    });

    const accessions = async (query: string) =>
      (await list(`q=fct-&${query}`)).items.map((w) => w.accessionNumber);
    expect(await accessions('f.visibility=private')).toEqual(['fct-3']);
    expect(await accessions('f.published=true')).toEqual(['fct-1']);
    expect(await accessions('f.published=false')).toEqual(['fct-2', 'fct-3']);
    expect(await accessions(`f.collection=${collection.id}`)).toEqual(['fct-2']);
    expect(await accessions('f.genre=photochrom%20prints')).toEqual(['fct-1', 'fct-2']);
    expect(await accessions('f.genre=photochrom%20prints&f.genre=panoramas')).toEqual(['fct-2']);
    expect(await accessions('f.year=1890-1899')).toEqual(['fct-1']);
    expect(await accessions('f.year=1905')).toEqual(['fct-2']);

    const narrowed = await list('q=fct-&facets=true&f.genre=photochrom%20prints');
    expect(narrowed.total).toBe(2);
    expect(narrowed.facets?.visibility.map((v) => v.count)).toEqual([2, 0, 0]);
  });

  // Met CC0 works on demo reach back to 3652 BCE: the decade facet offers `-3660--3651`, which
  // f.year refused before it took negative years.
  it('counts BCE decades and filters by them', async () => {
    for (const [accessionNumber, date] of [
      ['bce-1', '-3652/-3641'],
      ['bce-2', '1898'],
    ] as const) {
      await expectResponse(
        await editor().request('POST', '/works', {
          body: {
            accessionNumber,
            mods: { titleInfo: [{ title: accessionNumber }], originInfo: { dateCreated: date } },
            visibility: 'public',
          },
        }),
        'POST',
        '/works',
        201,
      );
    }
    const all = await list('q=bce-&facets=true');
    expect(all.facets?.year).toEqual([
      { value: '-3660--3651', label: '3660–3651 BCE', count: 1 },
      { value: '-3650--3641', label: '3650–3641 BCE', count: 1 },
      { value: '1890-1899', label: '1890s', count: 1 },
    ]);
    const accessions = async (query: string) =>
      (await list(`q=bce-&${query}`)).items.map((w) => w.accessionNumber);
    expect(await accessions('f.year=-3650--3641')).toEqual(['bce-1']);
    expect(await accessions('f.year=-3641')).toEqual(['bce-1']);
    expect(await accessions('f.year=-4000-1900')).toEqual(['bce-1', 'bce-2']);
  });

  it.each([
    ['an unknown visibility', 'f.visibility=secret'],
    ['a non-boolean published', 'f.published=yes'],
    ['a backwards year range', 'f.year=1900-1890'],
    ['a malformed year', 'f.year=1890s'],
    ['an empty genre', 'f.genre='],
    ['a non-boolean facets', 'facets=1'],
  ])('rejects %s', async (_name, query) => {
    await expectResponse(await viewer().request('GET', `/works?${query}`), 'GET', '/works', 400);
  });
});
