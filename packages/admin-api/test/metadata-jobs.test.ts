import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@aws-lambda-powertools/logger';
import { type Database } from '@cdl/db';
import {
  importSheetKey,
  memoryJobStorage,
  runExport,
  runImport,
  type JobRequest,
} from '@cdl/metadata-jobs';
import { mockClient } from 'aws-sdk-client-mock';
import { parse } from 'csv-parse/sync';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsJobPorts, type JobPorts } from '../src/index.js';
import {
  createTestApi,
  expectResponse,
  MISSING_ID,
  RECORD,
  USERS,
  type TestApi,
} from './support.js';

interface ExportBody {
  id: string;
  status: string;
  format: string;
  workCount: number;
  fileName: string | null;
  downloadUrl: string | null;
  error: string | null;
  selection: Record<string, unknown>;
}
interface ImportBody {
  id: string;
  status: string;
  version: number;
  updatedCount: number;
  unchangedCount: number;
  errorCount: number;
  issues: { code: string }[];
}
interface ImportCreatedBody {
  import: ImportBody;
  upload: { key: string; url: string; method: string; headers: Record<string, string> };
}
interface RowsBody {
  items: { row: number; status: string; errors: { code: string; column?: string }[] }[];
  nextCursor: string | null;
}

const storage = memoryJobStorage();
const requests: JobRequest[] = [];
const signed: { key: string; size?: number }[] = [];
const failNext = { invoke: false };
/** Runs the job in-process when true; otherwise leaves it queued (as Lambda would, briefly). */
let runJobs = true;

/** Fake ports: signing records the key; invoking runs the real job against PGlite and memory. */
function fakeJobs(db: Database): JobPorts {
  const deps = { db, storage, logger: new Logger({ logLevel: 'SILENT' }), progressEveryMs: 0 };
  return {
    signSheetUpload: (request) => {
      signed.push(request);
      return Promise.resolve({
        url: `https://ingest.example/${request.key}?X-Amz-Signature=x`,
        headers: { 'content-type': 'text/csv' },
      });
    },
    signDownload: ({ key }) =>
      Promise.resolve(`https://artifacts.example/${key}?X-Amz-Signature=y`),
    requestJob: async (request) => {
      if (failNext.invoke) {
        failNext.invoke = false;
        throw new Error('TooManyRequestsException');
      }
      requests.push(request);
      if (!runJobs) return;
      if (request.kind === 'export') await runExport(deps, request);
      else await runImport(deps, request);
    },
  };
}

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi(undefined, fakeJobs);
});
afterAll(async () => {
  await api.close();
});
beforeEach(() => {
  runJobs = true;
});

async function createWorks(prefix: string, titles: readonly string[]) {
  const ids: string[] = [];
  for (const [index, title] of titles.entries()) {
    const response = await api.as(USERS.editor).request('POST', '/works', {
      body: {
        accessionNumber: `${prefix}-${String(index + 1)}`,
        mods: { ...RECORD, titleInfo: [{ title }] },
      },
    });
    ids.push((await expectResponse<{ id: string }>(response, 'POST', '/works', 201)).id);
  }
  return ids;
}

describe('exports', () => {
  it('queue a job, answer 202 with Location, and offer a download once completed', async () => {
    const ids = await createWorks('EXA', ['=cmd|calc', 'Second']);
    const response = await api.as(USERS.viewer).request('POST', '/exports', {
      body: { format: 'csv', selection: { q: 'EXA' } },
    });
    const queued = await expectResponse<ExportBody>(response, 'POST', '/exports', 202);
    expect(response.headers.get('location')).toBe(`/api/admin/v1/exports/${queued.id}`);
    expect(queued).toMatchObject({ status: 'queued', format: 'csv', selection: { q: 'EXA' } });
    expect(requests.at(-1)).toEqual({ kind: 'export', id: queued.id, version: 1 });

    const read = await api.as(USERS.viewer).request('GET', `/exports/${queued.id}`);
    const done = await expectResponse<ExportBody>(read, 'GET', `/exports/${queued.id}`, 200);
    expect(read.headers.get('cache-control')).toBe('no-store');
    expect(done).toMatchObject({ status: 'completed', workCount: 2 });
    expect(done.fileName).toMatch(/\.csv$/);
    expect(done.downloadUrl).toBe(
      `https://artifacts.example/exports/${queued.id}/${done.fileName ?? ''}?X-Amz-Signature=y`,
    );
    const text = new TextDecoder().decode(
      storage.exports.get(`exports/${queued.id}/${done.fileName ?? ''}`)?.body,
    );
    const rows = parse<Record<string, string>>(text, { bom: true, columns: true });
    expect(rows.map((row) => [row['id'], row['titleInfo.title']])).toEqual([
      [ids[0], "'=cmd\\|calc"],
      [ids[1], 'Second'],
    ]);

    const list = await api.as(USERS.viewer).request('GET', '/exports?limit=1');
    const page = await expectResponse<{ items: ExportBody[] }>(list, 'GET', '/exports', 200);
    expect(page.items[0]).toMatchObject({ id: queued.id, downloadUrl: null });
  });

  it('show running and failed exports without a download', async () => {
    runJobs = false;
    const response = await api.as(USERS.viewer).request('POST', '/exports', {
      body: { format: 'mods' },
    });
    const queued = await expectResponse<ExportBody>(response, 'POST', '/exports', 202);
    const read = await api.as(USERS.viewer).request('GET', `/exports/${queued.id}`);
    expect(
      await expectResponse<ExportBody>(read, 'GET', `/exports/${queued.id}`, 200),
    ).toMatchObject({ status: 'queued', downloadUrl: null, fileName: null, selection: {} });

    failNext.invoke = true;
    const failing = await api.as(USERS.viewer).request('POST', '/exports', {
      body: { format: 'csv' },
    });
    await expectResponse(failing, 'POST', '/exports', 500);
    const all = await api.as(USERS.viewer).request('GET', '/exports');
    const page = await expectResponse<{ items: ExportBody[] }>(all, 'GET', '/exports', 200);
    expect(page.items[0]).toMatchObject({
      status: 'failed',
      error: 'the export job could not be started; try again',
    });
  });

  it('validate the request and need a signed-in viewer', async () => {
    for (const body of [
      { format: 'xlsx' },
      { format: 'csv', selection: { workIds: [] } },
      { format: 'csv', selection: { q: '   ' } },
      { format: 'csv', selection: { tag: 'x' } },
    ]) {
      const response = await api.as(USERS.viewer).request('POST', '/exports', { body });
      await expectResponse(response, 'POST', '/exports', 400);
    }
    await expectResponse(
      await api.as(USERS.none).request('POST', '/exports', { body: { format: 'csv' } }),
      'POST',
      '/exports',
      403,
    );
    await expectResponse(
      await api.as(USERS.viewer).request('GET', `/exports/${MISSING_ID}`),
      'GET',
      `/exports/${MISSING_ID}`,
      404,
    );
  });
});

describe('metadata imports', () => {
  async function importSheet(csv: string, who: Record<string, unknown> = USERS.editor) {
    const bytes = new TextEncoder().encode(csv);
    const created = await api.as(who).request('POST', '/metadata-imports', {
      body: { label: 'fix titles', sheet: { size: bytes.byteLength } },
    });
    const body = await expectResponse<ImportCreatedBody>(created, 'POST', '/metadata-imports', 201);
    expect(body.upload).toMatchObject({
      key: importSheetKey(body.import.id),
      method: 'PUT',
      headers: { 'content-type': 'text/csv' },
    });
    expect(signed.at(-1)).toEqual({ key: body.upload.key, size: bytes.byteLength });
    storage.sheets.set(body.upload.key, bytes);
    const path = `/metadata-imports/${body.import.id}/start`;
    const started = await expectResponse<ImportBody>(
      await api.as(who).request('POST', path),
      'POST',
      path,
      202,
    );
    expect(started.status).toBe('validating');
    const read = `/metadata-imports/${body.import.id}`;
    return expectResponse<ImportBody>(
      await api.as(USERS.viewer).request('GET', read),
      'GET',
      read,
      200,
    );
  }

  it('apply an edited export: updated works get revisions; rows report what happened', async () => {
    const ids = await createWorks('IMA', ['One', 'Two']);
    const csv = [
      'id,version,accession_number,titleInfo.title',
      `${ids[0] ?? ''},1,IMA-1,One (edited)`,
      `${ids[1] ?? ''},1,IMA-2,Two`,
    ].join('\r\n');
    const done = await importSheet(csv);
    expect(done).toMatchObject({ status: 'completed', updatedCount: 1, unchangedCount: 1 });

    const rowsPath = `/metadata-imports/${done.id}/rows`;
    const rows = await expectResponse<RowsBody>(
      await api.as(USERS.viewer).request('GET', `${rowsPath}?status=updated`),
      'GET',
      rowsPath,
      200,
    );
    expect(rows.items.map((r) => [r.row, r.status])).toEqual([[2, 'updated']]);
    const revisionsPath = `/works/${ids[0] ?? ''}/revisions`;
    const revisions = await expectResponse<{ items: { version: number; createdBy: string }[] }>(
      await api.as(USERS.viewer).request('GET', revisionsPath),
      'GET',
      revisionsPath,
      200,
    );
    expect(revisions.items.map((r) => [r.version, r.createdBy])).toEqual([
      [2, 'ed'],
      [1, 'ed'],
    ]);

    // Started once only.
    const again = `/metadata-imports/${done.id}/start`;
    await expectResponse(await api.as(USERS.editor).request('POST', again), 'POST', again, 409);
  });

  it('refuse an invalid sheet with per-row errors', async () => {
    const [id] = await createWorks('IMB', ['Kept']);
    const done = await importSheet(
      ['id,version,titleInfo.title,originInfo.dateCreated', `${id ?? ''},1,Kept,someday`].join(
        '\r\n',
      ),
    );
    expect(done).toMatchObject({ status: 'invalid', errorCount: 1, updatedCount: 0 });
    const rowsPath = `/metadata-imports/${done.id}/rows`;
    const rows = await expectResponse<RowsBody>(
      await api.as(USERS.viewer).request('GET', `${rowsPath}?status=invalid`),
      'GET',
      rowsPath,
      200,
    );
    expect(rows.items[0]?.errors[0]).toMatchObject({
      code: 'metadata-invalid',
      column: 'originInfo.dateCreated',
    });
  });

  it('need an editor to import; viewers may read', async () => {
    const body = { sheet: { size: 10 } };
    await expectResponse(
      await api.as(USERS.viewer).request('POST', '/metadata-imports', { body }),
      'POST',
      '/metadata-imports',
      403,
    );
    await expectResponse(
      await api.as(USERS.editor).request('POST', '/metadata-imports', {
        body: { sheet: { size: 11 * 1024 * 1024 } },
      }),
      'POST',
      '/metadata-imports',
      400,
    );
    const list = await api.as(USERS.viewer).request('GET', '/metadata-imports');
    expect(
      (await expectResponse<{ items: unknown[] }>(list, 'GET', '/metadata-imports', 200)).items
        .length,
    ).toBeGreaterThan(0);
    const missing = `/metadata-imports/${MISSING_ID}/start`;
    await expectResponse(await api.as(USERS.editor).request('POST', missing), 'POST', missing, 404);
  });

  it('fail the import when the job cannot be started', async () => {
    const created = await api.as(USERS.editor).request('POST', '/metadata-imports', {
      body: { sheet: { size: 5 } },
    });
    const { import: imp } = await expectResponse<ImportCreatedBody>(
      created,
      'POST',
      '/metadata-imports',
      201,
    );
    failNext.invoke = true;
    const path = `/metadata-imports/${imp.id}/start`;
    await expectResponse(await api.as(USERS.editor).request('POST', path), 'POST', path, 500);
    const read = `/metadata-imports/${imp.id}`;
    const failed = await expectResponse<ImportBody>(
      await api.as(USERS.viewer).request('GET', read),
      'GET',
      read,
      200,
    );
    expect(failed.status).toBe('failed');
    expect(failed.issues.map((i) => i.code)).toEqual(['job-failed']);
  });
});

describe('awsJobPorts', () => {
  const lambda = mockClient(LambdaClient);
  const ports = awsJobPorts({
    s3: new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    }),
    lambda: new LambdaClient({}),
    ingestBucket: 'cdl-x-ingest-1',
    artifactsBucket: 'cdl-x-artifacts-1',
    jobsFunction: 'cdl-x-metadata-jobs',
  });

  it('pins the sheet upload to text/csv and its size, and signs short downloads', async () => {
    const upload = await ports.signSheetUpload({ key: 'imports/a/sheet.csv', size: 42 });
    const url = new URL(upload.url);
    expect(url.hostname).toBe('cdl-x-ingest-1.s3.us-east-1.amazonaws.com');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(upload.headers).toEqual({ 'content-type': 'text/csv' });
    const download = new URL(await ports.signDownload({ key: 'exports/a/f.csv' }));
    expect(download.hostname).toBe('cdl-x-artifacts-1.s3.us-east-1.amazonaws.com');
    expect(download.searchParams.get('X-Amz-Expires')).toBe('300');
  });

  it('invokes the jobs function asynchronously', async () => {
    lambda.on(InvokeCommand).resolves({ StatusCode: 202 });
    await ports.requestJob({ kind: 'export', id: MISSING_ID, version: 1 });
    const input = lambda.commandCalls(InvokeCommand)[0]?.args[0].input;
    expect(input).toMatchObject({ FunctionName: 'cdl-x-metadata-jobs', InvocationType: 'Event' });
    expect(JSON.parse(new TextDecoder().decode(input?.Payload as Uint8Array))).toEqual({
      kind: 'export',
      id: MISSING_ID,
      version: 1,
    });
    lambda.on(InvokeCommand).resolves({ StatusCode: 500 });
    await expect(ports.requestJob({ kind: 'import', id: MISSING_ID, version: 2 })).rejects.toThrow(
      /returned 500/,
    );
  });
});
