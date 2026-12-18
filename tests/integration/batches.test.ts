import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpIngest, waitForProcessing } from './support/ingest.js';
import { awsClientConfig, deploymentTarget, stageUnderTest } from './support/stage.js';

/**
 * Slice S5a against a deployed stage: batches over the Admin API, presigned uploads straight to
 * the ingest bucket (content type and size pinned by the signature), the asynchronous
 * ingest-validate function (bad sheet: per-row errors and no works; good sheet: valid) and
 * approval with If-Match, which starts processing (S5b; the workflow itself is tested in
 * ingest-workflow.test.ts).
 *
 * Batches, their uploads and the throwaway users are run-scoped and deleted afterwards.
 */

const stage = stageUnderTest();
const run = `it${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const fixtures = join(import.meta.dirname, '..', '..', 'packages', 'ingest', 'test', 'fixtures');
const TIFF = new Uint8Array(readFileSync(join(fixtures, 'tiny.tif')));
const JPEG = new Uint8Array(readFileSync(join(fixtures, 'tiny.jpg')));

let session: AdminApiSession;
let ingestBucket: string;
const s3 = new S3Client(awsClientConfig);
const batchIds: string[] = [];
const approvedIds: string[] = [];

interface Batch {
  id: string;
  status: string;
  version: number;
  rowCount: number;
  okCount: number;
  errorCount: number;
  issues: { code: string }[];
  approvedBy: string | null;
}
interface Upload {
  key: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  path?: string;
}
interface Rows {
  items: {
    row: number;
    status: string;
    errors: { code: string; column?: string }[];
    data: { file?: { key: string; mime: string; size: number }; work?: unknown };
  }[];
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  ingestBucket = required(session.data, 'IngestBucketName');
  // Wake the writer (it may be auto-paused) so the tests below measure behaviour, not resume.
  await session.db.execute(sql`select 1`);
}, 180_000);

afterAll(async () => {
  // Approval starts processing (S5b), so the good sheet's works, masters and pyramids go too.
  await waitForSettled();
  await cleanUpIngest(session, run, batchIds);
  await session.close();
}, 300_000);

/** Lets the approved batch's processing end before its records are deleted. */
async function waitForSettled(): Promise<void> {
  for (const id of approvedIds) await waitForProcessing(session, id);
}

async function createBatch(label: string): Promise<Batch> {
  const response = await session.call('editor', 'POST', '/batches', { body: { label } });
  expect(response.status, response.text).toBe(201);
  const batch = response.json() as Batch;
  batchIds.push(batch.id);
  return batch;
}

/** Requests upload URLs and PUTs every body through them, as a browser would. */
async function upload(
  batchId: string,
  content: {
    readonly sheet?: string;
    readonly files?: readonly { path: string; contentType: string; body: Uint8Array }[];
  },
): Promise<void> {
  const sheet = content.sheet !== undefined ? new TextEncoder().encode(content.sheet) : undefined;
  const files = content.files ?? [];
  const response = await session.call('editor', 'POST', `/batches/${batchId}/uploads`, {
    body: {
      ...(sheet !== undefined ? { sheet: { size: sheet.byteLength } } : {}),
      ...(files.length > 0
        ? {
            files: files.map(({ path, contentType, body }) => ({
              path,
              contentType,
              size: body.byteLength,
            })),
          }
        : {}),
    },
  });
  expect(response.status, response.text).toBe(200);
  const uploads = response.json() as { sheet: Upload | null; files: Upload[] };
  const puts: [Upload, Uint8Array][] = [
    ...(uploads.sheet !== null && sheet !== undefined
      ? [[uploads.sheet, sheet] as [Upload, Uint8Array]]
      : []),
    ...uploads.files.map(
      (target, index) => [target, files[index]?.body ?? new Uint8Array()] as [Upload, Uint8Array],
    ),
  ];
  for (const [target, body] of puts) {
    const put = await fetch(target.url, { method: 'PUT', headers: target.headers, body });
    expect(put.status, `${target.key}: ${await put.text()}`).toBe(200);
  }
}

/** Starts validation and polls until the run has ended. */
async function validate(batchId: string): Promise<Batch> {
  const started = await session.call('editor', 'POST', `/batches/${batchId}/validate`);
  expect(started.status, started.text).toBe(202);
  expect((started.json() as Batch).status).toBe('validating');
  const deadline = Date.now() + 150_000;
  for (;;) {
    const response = await session.call('viewer', 'GET', `/batches/${batchId}`);
    const batch = response.json() as Batch;
    if (batch.status !== 'validating') return batch;
    if (Date.now() > deadline) throw new Error(`batch ${batchId} is still validating`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function worksOfRun(): Promise<number> {
  const result = await session.db.execute(
    sql`select count(*)::int as n from works where accession_number like ${`${run}%`}`,
  );
  return rowsOf<{ n: number }>(result)[0]?.n ?? -1;
}

const HEADER = 'work_accession_number,file_accession_number,filename,role,label,titleInfo.title';

describe('batches over the deployed stack', () => {
  it('creates batches idempotently and only for editors', async () => {
    const headers = { 'idempotency-key': `${run}-create` };
    const first = await session.call('editor', 'POST', '/batches', {
      body: { label: 'Idempotent' },
      headers,
    });
    expect(first.status, first.text).toBe(201);
    const batch = first.json() as Batch;
    batchIds.push(batch.id);
    const again = await session.call('editor', 'POST', '/batches', {
      body: { label: 'Idempotent' },
      headers,
    });
    expect(again.status).toBe(200);
    expect((again.json() as Batch).id).toBe(batch.id);
    expect(
      (await session.call('viewer', 'POST', '/batches', { body: { label: 'x' } })).status,
    ).toBe(403);
    if (session.hasRole('none')) {
      expect((await session.call('none', 'GET', `/batches/${batch.id}`)).status).toBe(403);
    }
    expect((await session.call(null, 'GET', '/batches', { token: null })).status).toBe(401);
  });

  it('signs uploads into the batch prefix and S3 enforces the signed type and size', async () => {
    const batch = await createBatch('Signatures');
    const response = await session.call('editor', 'POST', `/batches/${batch.id}/uploads`, {
      body: { files: [{ path: 'box 1/a.tif', contentType: 'image/tiff', size: TIFF.byteLength }] },
    });
    expect(response.status, response.text).toBe(200);
    const [target] = (response.json() as { files: Upload[] }).files;
    if (target === undefined) throw new Error('no upload');
    expect(target.key).toBe(`batches/${batch.id}/files/box 1/a.tif`);
    expect(new URL(target.url).hostname).toBe(
      `${ingestBucket}.s3.${deploymentTarget.region}.amazonaws.com`,
    );

    const wrongType = await fetch(target.url, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: TIFF,
    });
    expect(wrongType.status).toBe(403);
    const wrongSize = await fetch(target.url, {
      method: 'PUT',
      headers: target.headers,
      body: new Uint8Array([...TIFF, 0]),
    });
    expect(wrongSize.status).toBe(403);
    const ok = await fetch(target.url, { method: 'PUT', headers: target.headers, body: TIFF });
    expect(ok.status, await ok.text()).toBe(200);
    const head = await s3.send(new HeadObjectCommand({ Bucket: ingestBucket, Key: target.key }));
    expect(head).toMatchObject({ ContentType: 'image/tiff', ContentLength: TIFF.byteLength });
  });

  it('reports a batch without a sheet as sheet-missing', async () => {
    const batch = await createBatch('No sheet');
    expect(await validate(batch.id)).toMatchObject({
      status: 'invalid',
      rowCount: 0,
      issues: [{ code: 'sheet-missing' }],
    });
  });

  it('records per-row errors for a bad sheet and creates no works', async () => {
    const batch = await createBatch('Bad sheet');
    await upload(batch.id, {
      sheet: [
        HEADER,
        `${run}-B1,${run}-B1-1,b1.tif,A,Front,Fine row`,
        `${run}-B2,${run}-B1-1,b2.tif,A,,Duplicate file accession`,
        `${run}-B3,${run}-B3-1,missing.tif,A,,Missing file`,
        `${run}-B4,${run}-B4-1,notes.txt,A,,Not an image`,
        `${run}-B5,${run}-B5-1,b5.tif,A,,`,
      ].join('\r\n'),
      files: [
        { path: 'b1.tif', contentType: 'image/tiff', body: TIFF },
        { path: 'b2.tif', contentType: 'image/tiff', body: TIFF },
        { path: 'notes.txt', contentType: 'text/plain', body: new TextEncoder().encode('hi') },
        { path: 'b5.tif', contentType: 'image/tiff', body: TIFF },
      ],
    });
    const validated = await validate(batch.id);
    expect(validated).toMatchObject({
      status: 'invalid',
      rowCount: 5,
      okCount: 1,
      errorCount: 4,
      issues: [],
    });

    const response = await session.call(
      'viewer',
      'GET',
      `/batches/${batch.id}/rows?status=invalid`,
    );
    expect(response.status, response.text).toBe(200);
    const { items } = response.json() as Rows;
    expect(items.map((row) => [row.row, row.errors.map((e) => `${e.code} ${e.column}`)])).toEqual([
      [3, ['file-accession-duplicate file_accession_number']],
      [4, ['file-missing filename']],
      [5, ['mime-not-allowed filename']],
      [6, ['metadata-invalid titleInfo']],
    ]);
    expect(await worksOfRun()).toBe(0);

    const approve = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${validated.version}"`,
    });
    expect(approve.status).toBe(409);
    expect(approve.json()).toMatchObject({ type: 'urn:cdl:problem:invalid-state' });
  });

  it('validates a good sheet and approves it with If-Match; validation creates no works', async () => {
    const batch = await createBatch('Good sheet');
    await upload(batch.id, {
      sheet: [
        HEADER,
        `${run}-G1,${run}-G1-1,box 1/g1-front.tif,A,Front,A good work`,
        `${run}-G1,${run}-G1-2,box 1/g1-back.jpg,A,Back,`,
        `${run}-G2,${run}-G2-1,g2.tif,A,,Another good work`,
      ].join('\r\n'),
      files: [
        { path: 'box 1/g1-front.tif', contentType: 'image/tiff', body: TIFF },
        { path: 'box 1/g1-back.jpg', contentType: 'image/jpeg', body: JPEG },
        { path: 'g2.tif', contentType: 'image/tiff', body: TIFF },
      ],
    });
    const validated = await validate(batch.id);
    expect(validated, JSON.stringify(validated)).toMatchObject({
      status: 'valid',
      rowCount: 3,
      okCount: 3,
      errorCount: 0,
    });
    const rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(rows.map((row) => row.data.file?.mime)).toEqual([
      'image/tiff',
      'image/jpeg',
      'image/tiff',
    ]);
    expect(rows[0]?.data.file).toMatchObject({
      key: `batches/${batch.id}/files/box 1/g1-front.tif`,
      size: TIFF.byteLength,
    });
    expect(rows[0]?.data.work).toMatchObject({ workType: 'image', visibility: 'private' });

    const path = `/batches/${batch.id}/approve`;
    expect((await session.call('editor', 'POST', path)).status).toBe(428);
    expect(
      (await session.call('viewer', 'POST', path, { ifMatch: `"${validated.version}"` })).status,
    ).toBe(403);
    const stale = await session.call('editor', 'POST', path, {
      ifMatch: `"${validated.version - 1}"`,
    });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe(`"${validated.version}"`);
    const approved = await session.call('editor', 'POST', path, {
      ifMatch: `"${validated.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    const body = approved.json() as Batch;
    expect(body).toMatchObject({ status: 'approved', approvedBy: session.usernameOf('editor') });
    approvedIds.push(batch.id);
    // Approval started processing (S5b), which moves the batch on (a new version) within
    // seconds: a repeat at the approved version is a no-op or, once processing began, a 412
    // with the current ETag, at which a repeat is a no-op again.
    let again = await session.call('admin', 'POST', path, { ifMatch: `"${body.version}"` });
    if (again.status === 412) {
      again = await session.call('admin', 'POST', path, {
        ifMatch: again.headers.get('etag') ?? '',
      });
    }
    expect(again.status, again.text).toBe(200);
    expect(again.json()).toMatchObject({ id: body.id, approvedBy: body.approvedBy });

    const uploads = await session.call('editor', 'POST', `/batches/${batch.id}/uploads`, {
      body: { sheet: { size: 10 } },
    });
    expect(uploads.status).toBe(409);

    // The approved batch reserves its accession numbers against every other batch.
    const rival = await createBatch('Rival');
    await upload(rival.id, {
      sheet: [HEADER, `${run}-G1,${run}-G1-1,dup.tif,A,,Same work again`].join('\r\n'),
      files: [{ path: 'dup.tif', contentType: 'image/tiff', body: TIFF }],
    });
    expect((await validate(rival.id)).status).toBe('invalid');
    const rivalRows = (
      (await session.call('viewer', 'GET', `/batches/${rival.id}/rows`)).json() as Rows
    ).items;
    // Reserved while the approved batch is processing, taken once it created the records.
    expect([
      ['work-reserved', 'file-accession-reserved'],
      ['work-exists', 'file-accession-exists'],
    ]).toContainEqual(rivalRows[0]?.errors.map((e) => e.code));
  });
});
