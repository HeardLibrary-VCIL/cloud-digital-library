import { completePage, ensurePages, fileSets, settlePage, upsertDerivative } from '@cdl/db';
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

interface FileSetBody {
  id: string;
  role: string;
  rank: number;
  label: string | null;
  hasImage: boolean;
}
interface ListBody<T> {
  items: T[];
}

const eqId = (id: string) => eq(fileSets.id, id);

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api.close();
});

const editor = () => api.as(USERS.editor);
const viewer = () => api.as(USERS.viewer);

async function workWithFileSets(accessionNumber: string, title = 'Flatirons from Chautauqua') {
  const work = await expectResponse<{ id: string }>(
    await editor().request('POST', '/works', {
      body: { accessionNumber, mods: { ...RECORD, titleInfo: [{ title }] } },
    }),
    'POST',
    '/works',
    201,
  );
  const rows = await api.db
    .insert(fileSets)
    .values([
      {
        workId: work.id,
        role: 'A',
        rank: 1,
        accessionNumber: `${accessionNumber}-a1`,
        label: 'Front',
        pyramidKey: 'pyramids/x.tif',
      },
      {
        workId: work.id,
        role: 'A',
        rank: 2,
        accessionNumber: `${accessionNumber}-a2`,
        label: 'Back',
      },
      {
        workId: work.id,
        role: 'P',
        rank: 1,
        accessionNumber: `${accessionNumber}-p1`,
        label: 'Master',
      },
    ])
    .returning({ id: fileSets.id });
  return { id: work.id, fileSetIds: rows.map((row) => row.id) };
}

describe('GET /works filters', () => {
  it('searches by keyword and accession prefix, and filters by collection', async () => {
    const mountains = await workWithFileSets('flt-mtn', 'Mountains at dawn');
    const lake = await workWithFileSets('flt-lake', 'A lake at dusk');
    const ids = async (query: string) =>
      (
        await expectResponse<ListBody<{ id: string }>>(
          await viewer().request('GET', `/works?${query}`),
          'GET',
          '/works',
          200,
        )
      ).items.map((w) => w.id);
    expect(await ids('q=dawn')).toEqual([mountains.id]);
    expect(await ids(`q=${encodeURIComponent('flt-')}`)).toEqual([mountains.id, lake.id]);

    const collection = await expectResponse<{ id: string }>(
      await editor().request('POST', '/collections', { body: { slug: 'flt', title: 'Filter' } }),
      'POST',
      '/collections',
      201,
    );
    await editor().request('PUT', `/collections/${collection.id}/works/${lake.id}`);
    expect(await ids(`f.collection=${collection.id}`)).toEqual([lake.id]);
    expect(await ids(`f.collection=${collection.id}&q=dawn`)).toEqual([]);

    const invalid = await viewer().request('GET', '/works?f.collection=nope');
    expect(invalid.status).toBe(400);
  });
});

describe('GET /works/{id}/file-sets', () => {
  it('lists access before preservation files, each by rank, without storage keys', async () => {
    const work = await workWithFileSets('fs-get');
    const body = await expectResponse<ListBody<FileSetBody & Record<string, unknown>>>(
      await viewer().request('GET', `/works/${work.id}/file-sets`),
      'GET',
      `/works/${work.id}/file-sets`,
      200,
    );
    expect(body.items.map((f) => [f.role, f.rank, f.label, f.hasImage])).toEqual([
      ['A', 1, 'Front', true],
      ['A', 2, 'Back', false],
      ['P', 1, 'Master', false],
    ]);
    expect(body.items[0]).not.toHaveProperty('pyramidKey');
    expect((await viewer().request('GET', `/works/${MISSING_ID}/file-sets`)).status).toBe(404);
    expect((await api.as(USERS.none).request('GET', `/works/${work.id}/file-sets`)).status).toBe(
      403,
    );
  });
});

describe('GET /works/{id}/file-sets: video and audio (S16b)', () => {
  it('gives media facts and the same-origin paths of finished streams and caption tracks', async () => {
    const work = await workWithFileSets('fs-av');
    const [film, tone] = work.fileSetIds as [string, string];
    const pt = (id: string) =>
      `media/${id.slice(0, 2)}/${id.slice(2, 4)}/${id.slice(4, 6)}/${id.slice(6, 8)}/${id}`;
    await api.db
      .update(fileSets)
      .set({ mediaKind: 'video', durationMs: 5000, media: { container: 'mp4' } })
      .where(eq(fileSets.id, film));
    await upsertDerivative(api.db, {
      fileSetId: film,
      kind: 'hls',
      key: `${pt(film)}/hls/index.m3u8`,
      status: 'complete',
    });
    await upsertDerivative(api.db, {
      fileSetId: film,
      kind: 'captions',
      language: 'en',
      key: `${pt(film)}/captions/en.vtt`,
      status: 'complete',
    });
    // Unfinished streams are not offered.
    await upsertDerivative(api.db, {
      fileSetId: tone,
      kind: 'hls',
      key: `${pt(tone)}/hls/index.m3u8`,
    });
    const body = await expectResponse<ListBody<Record<string, unknown>>>(
      await viewer().request('GET', `/works/${work.id}/file-sets`),
      'GET',
      `/works/${work.id}/file-sets`,
      200,
    );
    expect(body.items[0]).toMatchObject({
      mediaKind: 'video',
      durationMs: 5000,
      pageCount: null,
      media: { container: 'mp4' },
      delivery: {
        hls: `/${pt(film)}/hls/index.m3u8`,
        captions: [{ language: 'en', path: `/${pt(film)}/captions/en.vtt` }],
      },
    });
    expect(body.items[1]).toMatchObject({ mediaKind: null, delivery: { captions: [] } });
    expect(body.items[1]?.['delivery']).not.toHaveProperty('hls');
  });
});

describe('PDF file sets (S16d)', () => {
  it('lists a PDF with its kind, page count and download path, and pages it by cursor', async () => {
    const work = await workWithFileSets('fs-pdf');
    const pdf = work.fileSetIds[1] ?? '';
    await api.db
      .update(fileSets)
      .set({ mediaKind: 'pdf', pageCount: 3, status: 'complete' })
      .where(eqId(pdf));
    await upsertDerivative(api.db, {
      fileSetId: pdf,
      kind: 'download',
      key: `media/aa/bb/cc/dd/${pdf}/fs-pdf-a2.pdf`,
      status: 'complete',
    });
    const pages = await ensurePages(
      api.db,
      pdf,
      [1, 2, 3].map((seq) => ({ seq, label: `p. ${seq}`, attributes: {} })),
      (id) => `pyramids/${id}.tif`,
    );
    for (const p of pages.slice(0, 2)) {
      await settlePage(api.db, p.id, {
        status: 'complete',
        width: 2550,
        height: 3300,
        size: 1,
        attributes: {},
      });
    }

    const list = await expectResponse<ListBody<FileSetBody & Record<string, unknown>>>(
      await viewer().request('GET', `/works/${work.id}/file-sets`),
      'GET',
      `/works/${work.id}/file-sets`,
      200,
    );
    expect(list.items.map((f) => [f.label, f['mediaKind'], f['pageCount'], f['delivery']])).toEqual(
      [
        ['Front', null, null, { captions: [] }],
        ['Back', 'pdf', 3, { captions: [], download: `/media/aa/bb/cc/dd/${pdf}/fs-pdf-a2.pdf` }],
        ['Master', null, null, { captions: [] }],
      ],
    );

    const path = `/works/${work.id}/file-sets/${pdf}/pages`;
    const first = await expectResponse<
      ListBody<Record<string, unknown>> & { nextCursor: string | null }
    >(await viewer().request('GET', `${path}?limit=2`), 'GET', path, 200);
    expect(
      first.items.map((p) => [p['id'], p['seq'], p['label'], p['status'], p['width']]),
    ).toEqual([
      [pages[0]?.id, 1, 'p. 1', 'complete', 2550],
      [pages[1]?.id, 2, 'p. 2', 'complete', 2550],
    ]);
    const second = await expectResponse<
      ListBody<Record<string, unknown>> & { nextCursor: string | null }
    >(
      await viewer().request('GET', `${path}?limit=2&cursor=${first.nextCursor ?? ''}`),
      'GET',
      path,
      200,
    );
    expect(second.items.map((p) => [p['seq'], p['status']])).toEqual([[3, 'pending']]);
    expect(second.nextCursor).toBeNull();

    const other = await workWithFileSets('fs-pdf-other');
    expect(
      (await viewer().request('GET', `/works/${other.id}/file-sets/${pdf}/pages`)).status,
    ).toBe(404);
    expect((await viewer().request('GET', `${path}?cursor=nope`)).status).toBe(400);
  });
});

describe('PDF page text (S16e)', () => {
  it("reads one page's text and words, and lists which pages have text", async () => {
    const work = await workWithFileSets('fs-text');
    const pdf = work.fileSetIds[1] ?? '';
    await api.db
      .update(fileSets)
      .set({ mediaKind: 'pdf', pageCount: 2, status: 'complete' })
      .where(eqId(pdf));
    const pages = await ensurePages(
      api.db,
      pdf,
      [1, 2].map((seq) => ({ seq, label: `p. ${seq}`, attributes: {} })),
      (id) => `pyramids/${id}.tif`,
    );
    const done = { width: 2550, height: 3300, size: 1, attributes: {} };
    const [one, two] = pages;
    if (one === undefined || two === undefined) throw new Error('no pages');
    await completePage(api.db, { pageId: one.id, fileSetId: pdf, seq: 1 }, done, {
      engine: 'textract:DetectDocumentText',
      text: 'CHAUTAUQUA ASSEMBLY',
      words: [
        [302, 327, 536, 61, 'CHAUTAUQUA', 99.9],
        [860, 327, 400, 61, 'ASSEMBLY', 99.7],
      ],
      confidence: 99.8,
      rawKey: 'text/p0001.json',
    });
    await completePage(api.db, { pageId: two.id, fileSetId: pdf, seq: 2 }, done, null);

    const list = `/works/${work.id}/file-sets/${pdf}/pages`;
    const listed = await expectResponse<ListBody<Record<string, unknown>>>(
      await viewer().request('GET', list),
      'GET',
      list,
      200,
    );
    expect(listed.items.map((p) => [p['seq'], p['textEngine']])).toEqual([
      [1, 'textract:DetectDocumentText'],
      [2, null],
    ]);

    const path = `/works/${work.id}/file-sets/${pdf}/pages/1/text`;
    const text = await expectResponse(
      await viewer().request('GET', path),
      'GET',
      '/works/{id}/file-sets/{fileSetId}/pages/{seq}/text',
      200,
    );
    expect(text).toMatchObject({
      pageId: one.id,
      seq: 1,
      label: 'p. 1',
      width: 2550,
      height: 3300,
      engine: 'textract:DetectDocumentText',
      text: 'CHAUTAUQUA ASSEMBLY',
      words: [
        [302, 327, 536, 61, 'CHAUTAUQUA', 99.9],
        [860, 327, 400, 61, 'ASSEMBLY', 99.7],
      ],
      confidence: 99.8,
    });
    expect(text).not.toHaveProperty('rawKey');

    // No text on page 2, no page 3, another work's file set, not a page number.
    for (const [url, status] of [
      [`/works/${work.id}/file-sets/${pdf}/pages/2/text`, 404],
      [`/works/${work.id}/file-sets/${pdf}/pages/3/text`, 404],
      [`/works/${MISSING_ID}/file-sets/${pdf}/pages/1/text`, 404],
      [`/works/${work.id}/file-sets/${pdf}/pages/0/text`, 400],
    ] as const) {
      expect((await viewer().request('GET', url)).status, url).toBe(status);
    }
  });
});

describe('PUT /works/{id}/file-sets/order', () => {
  it('reorders one role with If-Match on the work and returns its new ETag', async () => {
    const work = await workWithFileSets('fs-order');
    const [front, back] = work.fileSetIds;
    const path = `/works/${work.id}/file-sets/order`;
    const body = { role: 'A', fileSetIds: [back, front] };

    expect(
      (await viewer().request('PUT', path, { body, headers: { 'if-match': '"1"' } })).status,
    ).toBe(403);
    expect((await editor().request('PUT', path, { body })).status).toBe(428);

    const response = await editor().request('PUT', path, { body, headers: { 'if-match': '"1"' } });
    expect(response.headers.get('etag')).toBe('"2"');
    const reordered = await expectResponse<ListBody<FileSetBody>>(response, 'PUT', path, 200);
    expect(reordered.items.map((f) => [f.label, f.rank])).toEqual([
      ['Back', 1],
      ['Front', 2],
      ['Master', 1],
    ]);

    const stale = await editor().request('PUT', path, { body, headers: { 'if-match': '"1"' } });
    await expectResponse(stale, 'PUT', path, 412);
    expect(stale.headers.get('etag')).toBe('"2"');

    const partial = await editor().request('PUT', path, {
      body: { role: 'A', fileSetIds: [front] },
      headers: { 'if-match': '"2"' },
    });
    expect(await expectResponse(partial, 'PUT', path, 422)).toMatchObject({
      type: 'urn:cdl:problem:invalid-reference',
    });
    const work2 = await expectResponse<{ version: number }>(
      await viewer().request('GET', `/works/${work.id}`),
      'GET',
      `/works/${work.id}`,
      200,
    );
    expect(work2.version).toBe(2);

    const revisions = await expectResponse<ListBody<{ version: number; createdBy: string }>>(
      await viewer().request('GET', `/works/${work.id}/revisions`),
      'GET',
      `/works/${work.id}/revisions`,
      200,
    );
    expect(revisions.items.map((r) => [r.version, r.createdBy])).toEqual([
      [2, 'ed'],
      [1, 'ed'],
    ]);
  });

  it('validates the body', async () => {
    const work = await workWithFileSets('fs-invalid');
    const path = `/works/${work.id}/file-sets/order`;
    const response = await editor().request('PUT', path, {
      body: { role: 'X', fileSetIds: ['nope'] },
      headers: { 'if-match': '"1"' },
    });
    const problem = await expectResponse<{ errors: { pointer: string }[] }>(
      response,
      'PUT',
      path,
      400,
    );
    expect(problem.errors.map((e) => e.pointer).sort()).toEqual(['/fileSetIds/0', '/role']);
  });
});

describe('GET /works/{id}/collections', () => {
  it('lists the collections of a work', async () => {
    const work = await workWithFileSets('wc-get');
    const collection = await expectResponse<{ id: string }>(
      await editor().request('POST', '/collections', {
        body: { slug: 'wc-get', title: 'Works and collections' },
      }),
      'POST',
      '/collections',
      201,
    );
    const path = `/works/${work.id}/collections`;
    expect(
      (
        await expectResponse<ListBody<unknown>>(
          await viewer().request('GET', path),
          'GET',
          path,
          200,
        )
      ).items,
    ).toEqual([]);
    await editor().request('PUT', `/collections/${collection.id}/works/${work.id}`);
    expect(
      (
        await expectResponse<ListBody<unknown>>(
          await viewer().request('GET', path),
          'GET',
          path,
          200,
        )
      ).items,
    ).toEqual([{ id: collection.id, slug: 'wc-get', title: 'Works and collections', position: 1 }]);
    expect((await viewer().request('GET', `/works/${MISSING_ID}/collections`)).status).toBe(404);
  });
});
