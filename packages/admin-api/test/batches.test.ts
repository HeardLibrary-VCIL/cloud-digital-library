import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { ingestBatches, works, type Database } from '@cdl/db';
import {
  batchFileKey,
  batchSheetKey,
  memoryBatchStorage,
  validateBatch,
  type ValidationRequest,
} from '@cdl/ingest';
import { mockClient } from 'aws-sdk-client-mock';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awsIngestPorts, type IngestPorts, type UploadRequest } from '../src/index.js';
import {
  appFor,
  callerFor,
  createTestApi,
  expectResponse,
  MISSING_ID,
  USERS,
  type TestApi,
} from './support.js';

interface BatchBody {
  id: string;
  status: string;
  version: number;
  rowCount: number;
  okCount: number;
  errorCount: number;
  issues: { code: string }[];
  approvedBy: string | null;
  publishOnCompletion: boolean;
  collectionId: string | null;
  processing: { transcribe: boolean };
}
interface UploadsBody {
  sheet: { key: string; url: string; headers: Record<string, string> } | null;
  files: { path: string; key: string; url: string; method: string }[];
  expiresAt: string;
}
interface RowsBody {
  items: { row: number; status: string; errors: { code: string; column?: string }[] }[];
  nextCursor: string | null;
}

/** The S3 bucket as the fake ports see it: tests "upload" by writing here. */
const objects = new Map<string, Uint8Array>();
const signed: UploadRequest[] = [];
const validations: ValidationRequest[] = [];
const processing: { batchId: string; version: number }[] = [];
/** Makes the next signing, validator invocation or workflow start fail, as AWS might. */
const failNext = { sign: false, invoke: false, start: false };

/** Fake ports: signing records the request; validation runs the real validator in-process. */
function fakeIngest(db: Database): IngestPorts {
  return {
    signUpload: (request) => {
      if (failNext.sign) {
        failNext.sign = false;
        return Promise.reject(new Error('ExpiredToken'));
      }
      signed.push(request);
      return Promise.resolve({
        url: `https://ingest.example/${encodeURI(request.key)}?X-Amz-Signature=x`,
        headers: { 'content-type': request.contentType },
      });
    },
    requestValidation: async (request) => {
      if (failNext.invoke) {
        failNext.invoke = false;
        throw new Error('TooManyRequestsException');
      }
      validations.push(request);
      await validateBatch({ db, storage: memoryBatchStorage(objects) }, request);
    },
    startProcessing: (request) => {
      if (failNext.start) {
        failNext.start = false;
        return Promise.reject(new Error('ThrottlingException'));
      }
      processing.push(request);
      return Promise.resolve();
    },
  };
}

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi(fakeIngest);
});
afterAll(async () => {
  await api.close();
});

const editor = () => api.as(USERS.editor);
const viewer = () => api.as(USERS.viewer);

const TIFF = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const HEADER = 'work_accession_number,file_accession_number,filename,role,titleInfo.title';

async function create(label = 'Box 1'): Promise<BatchBody> {
  return expectResponse<BatchBody>(
    await editor().request('POST', '/batches', { body: { label } }),
    'POST',
    '/batches',
    201,
  );
}

async function read(id: string): Promise<BatchBody> {
  return expectResponse<BatchBody>(
    await viewer().request('GET', `/batches/${id}`),
    'GET',
    `/batches/${id}`,
    200,
  );
}

async function validate(id: string): Promise<BatchBody> {
  const path = `/batches/${id}/validate`;
  const accepted = await expectResponse<BatchBody>(
    await editor().request('POST', path),
    'POST',
    path,
    202,
  );
  expect(accepted.status).toBe('validating');
  return read(id);
}

async function workCount(): Promise<number> {
  const [row] = await api.db.select({ n: count() }).from(works);
  return row?.n ?? 0;
}

describe('POST /batches', () => {
  it('creates a batch with ETag and Location', async () => {
    const response = await editor().request('POST', '/batches', { body: { label: 'Box 1' } });
    expect(response.headers.get('etag')).toBe('"1"');
    const batch = await expectResponse<BatchBody>(response, 'POST', '/batches', 201);
    expect(response.headers.get('location')).toBe(`/api/admin/v1/batches/${batch.id}`);
    expect(batch).toMatchObject({ status: 'created', version: 1, rowCount: 0, issues: [] });
  });

  it('answers a retried Idempotency-Key with the same batch (200), and 409 on other reuse', async () => {
    const headers = { 'idempotency-key': 'retry-me-1' };
    const first = await expectResponse<BatchBody>(
      await editor().request('POST', '/batches', { body: { label: 'L' }, headers }),
      'POST',
      '/batches',
      201,
    );
    const again = await expectResponse<BatchBody>(
      await editor().request('POST', '/batches', { body: { label: 'L' }, headers }),
      'POST',
      '/batches',
      200,
    );
    expect(again.id).toBe(first.id);
    await expectResponse(
      await api.as(USERS.admin).request('POST', '/batches', { body: { label: 'L' }, headers }),
      'POST',
      '/batches',
      409,
    );
    await expectResponse(
      await editor().request('POST', '/batches', {
        body: {},
        headers: { 'idempotency-key': 'has spaces' },
      }),
      'POST',
      '/batches',
      400,
    );
  });

  it('lists batches newest first', async () => {
    const newest = await create('newest');
    const page = await expectResponse<{ items: BatchBody[] }>(
      await viewer().request('GET', '/batches?limit=2'),
      'GET',
      '/batches',
      200,
    );
    expect(page.items[0]?.id).toBe(newest.id);
  });
});

describe('POST /batches/{id}/uploads', () => {
  it('signs the sheet and each file under the batch prefix, pinning type and size', async () => {
    const batch = await create();
    const path = `/batches/${batch.id}/uploads`;
    signed.length = 0;
    const uploads = await expectResponse<UploadsBody>(
      await editor().request('POST', path, {
        body: {
          sheet: { size: 120 },
          files: [{ path: 'box 1/0001.tif', contentType: 'image/tiff', size: 1000 }],
        },
      }),
      'POST',
      path,
      200,
    );
    expect(signed).toEqual([
      { key: batchSheetKey(batch.id), contentType: 'text/csv', size: 120 },
      { key: batchFileKey(batch.id, 'box 1/0001.tif'), contentType: 'image/tiff', size: 1000 },
    ]);
    expect(uploads.sheet).toMatchObject({
      key: batchSheetKey(batch.id),
      headers: { 'content-type': 'text/csv' },
    });
    expect(uploads.files).toEqual([
      expect.objectContaining({ path: 'box 1/0001.tif', method: 'PUT' }) as object,
    ]);
    const ttl = Date.parse(uploads.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000);
  });

  it.each([
    ['nothing', {}],
    ['an unsafe path', { files: [{ path: '../x.tif', contentType: 'image/tiff', size: 1 }] }],
    ['an empty file', { files: [{ path: 'a.tif', contentType: 'image/tiff', size: 0 }] }],
    ['a file over 5 GiB', { files: [{ path: 'a.tif', contentType: 'image/tiff', size: 2 ** 33 }] }],
    ['a bad media type', { files: [{ path: 'a.tif', contentType: 'TIFF please', size: 1 }] }],
    [
      'one path twice',
      {
        files: [
          { path: 'a.tif', contentType: 'image/tiff', size: 1 },
          { path: 'a.tif', contentType: 'image/tiff', size: 2 },
        ],
      },
    ],
    ['a sheet over 10 MiB', { sheet: { size: 10 * 1024 * 1024 + 1 } }],
  ])('refuses %s', async (_name, body) => {
    const batch = await create();
    const path = `/batches/${batch.id}/uploads`;
    await expectResponse(await editor().request('POST', path, { body }), 'POST', path, 400);
  });

  it('answers 404 for an unknown batch', async () => {
    const path = `/batches/${MISSING_ID}/uploads`;
    await expectResponse(
      await editor().request('POST', path, { body: { sheet: { size: 1 } } }),
      'POST',
      path,
      404,
    );
  });
});

describe('validation and approval', () => {
  it('reports per-row errors for a bad sheet and creates no works', async () => {
    const before = await workCount();
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode(
        [
          HEADER,
          'B1,B1-1,b1.tif,A,First',
          'B2,B1-1,missing.tif,X,Second',
          'B3,B3-1,b3.tif,A,',
        ].join('\r\n'),
      ),
    );
    objects.set(batchFileKey(batch.id, 'b1.tif'), TIFF);
    objects.set(batchFileKey(batch.id, 'b3.tif'), TIFF);

    const validated = await validate(batch.id);
    expect(validated).toMatchObject({ status: 'invalid', rowCount: 3, okCount: 1, errorCount: 2 });
    const path = `/batches/${batch.id}/rows`;
    const rows = await expectResponse<RowsBody>(
      await viewer().request('GET', `${path}?status=invalid`),
      'GET',
      path,
      200,
    );
    expect(rows.items.map((row) => [row.row, row.errors.map((e) => e.code)])).toEqual([
      [
        3,
        ['invalid-value', 'work-without-access-file', 'file-accession-duplicate', 'file-missing'],
      ],
      [4, ['metadata-invalid']],
    ]);
    expect(await workCount()).toBe(before);

    // An invalid batch cannot be approved.
    const approve = `/batches/${batch.id}/approve`;
    await expectResponse(
      await editor().request('POST', approve, {
        headers: { 'if-match': `"${validated.version}"` },
      }),
      'POST',
      approve,
      409,
    );
  });

  it('validates a good sheet, approves it once and treats a repeat as a no-op', async () => {
    const before = await workCount();
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode([HEADER, 'G1,G1-1,g1.tif,A,Good one'].join('\r\n')),
    );
    objects.set(batchFileKey(batch.id, 'g1.tif'), TIFF);
    const validated = await validate(batch.id);
    expect(validated).toMatchObject({ status: 'valid', rowCount: 1, okCount: 1, errorCount: 0 });
    expect(validations.at(-1)).toEqual({ batchId: batch.id, version: validated.version - 1 });

    const path = `/batches/${batch.id}/approve`;
    await expectResponse(await editor().request('POST', path), 'POST', path, 428);
    await expectResponse(await viewer().request('POST', path), 'POST', path, 403);
    const stale = await editor().request('POST', path, {
      headers: { 'if-match': `"${validated.version - 1}"` },
    });
    expect(stale.headers.get('etag')).toBe(`"${validated.version}"`);
    await expectResponse(stale, 'POST', path, 412);

    const response = await editor().request('POST', path, {
      headers: { 'if-match': `"${validated.version}"` },
    });
    const approved = await expectResponse<BatchBody>(response, 'POST', path, 200);
    expect(approved).toMatchObject({ status: 'approved', approvedBy: 'ed' });
    expect(response.headers.get('etag')).toBe(`"${approved.version}"`);
    expect(processing.at(-1)).toEqual({ batchId: batch.id, version: approved.version });
    const started = processing.length;
    const again = await expectResponse<BatchBody>(
      await api.as(USERS.admin).request('POST', path, {
        headers: { 'if-match': `"${approved.version}"` },
      }),
      'POST',
      path,
      200,
    );
    expect(again).toEqual(approved);
    // Still approved (the workflow has not picked it up): the same execution is asked for again.
    expect(processing.slice(started)).toEqual([{ batchId: batch.id, version: approved.version }]);

    // Approval is final: no more uploads or validations; and still no works (S5b creates them).
    const uploads = `/batches/${batch.id}/uploads`;
    await expectResponse(
      await editor().request('POST', uploads, { body: { sheet: { size: 1 } } }),
      'POST',
      uploads,
      409,
    );
    const validatePath = `/batches/${batch.id}/validate`;
    const refused = await expectResponse<{ type: string }>(
      await editor().request('POST', validatePath),
      'POST',
      validatePath,
      409,
    );
    expect(refused.type).toBe('urn:cdl:problem:invalid-state');
    expect(await workCount()).toBe(before);
  });

  it('records completion options at approval and refuses a missing collection or other options', async () => {
    const collection = await expectResponse<{ id: string }>(
      await editor().request('POST', '/collections', {
        body: { slug: 'approve-options', title: 'Approve options' },
      }),
      'POST',
      '/collections',
      201,
    );
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode([HEADER, 'O1,O1-1,o1.tif,A,Options'].join('\r\n')),
    );
    objects.set(batchFileKey(batch.id, 'o1.tif'), TIFF);
    const validated = await validate(batch.id);
    expect(validated).toMatchObject({
      publishOnCompletion: false,
      collectionId: null,
      processing: { transcribe: false },
    });
    const path = `/batches/${batch.id}/approve`;
    const approve = (version: number, body: unknown) =>
      editor().request('POST', path, { headers: { 'if-match': `"${version}"` }, body });

    const missing = await expectResponse<{ type: string }>(
      await approve(validated.version, { collectionId: MISSING_ID }),
      'POST',
      path,
      422,
    );
    expect(missing.type).toBe('urn:cdl:problem:invalid-reference');
    await expectResponse(
      await approve(validated.version, { publishOnCompletion: 'yes' }),
      'POST',
      path,
      400,
    );
    // Processing options: a closed object, each option typed.
    for (const processing of [{ transcribe: 'yes' }, { keyframes: true }, true]) {
      await expectResponse(await approve(validated.version, { processing }), 'POST', path, 400);
    }
    expect((await read(batch.id)).status).toBe('valid');

    const options = {
      publishOnCompletion: true,
      collectionId: collection.id,
      processing: { transcribe: true },
    };
    const approved = await expectResponse<BatchBody>(
      await approve(validated.version, options),
      'POST',
      path,
      200,
    );
    expect(approved).toMatchObject({ status: 'approved', ...options });
    expect(await read(batch.id)).toMatchObject({ processing: { transcribe: true } });
    // Again: the same options or none are a no-op, others a conflict.
    await expectResponse(await approve(approved.version, options), 'POST', path, 200);
    await expectResponse(await approve(approved.version, {}), 'POST', path, 200);
    const conflict = await expectResponse<{ detail: string }>(
      await approve(approved.version, { publishOnCompletion: false }),
      'POST',
      path,
      409,
    );
    expect(conflict.detail).toContain('other completion options');
    await expectResponse(
      await approve(approved.version, { processing: { transcribe: false } }),
      'POST',
      path,
      409,
    );
  });

  it('starts the workflow only while the batch waits for it, and recovers a failed start', async () => {
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode([HEADER, 'S1,S1-1,s1.tif,A,Started'].join('\r\n')),
    );
    objects.set(batchFileKey(batch.id, 's1.tif'), TIFF);
    const validated = await validate(batch.id);
    const path = `/batches/${batch.id}/approve`;
    const ifMatch = (version: number) => ({ headers: { 'if-match': `"${version}"` } });

    failNext.start = true;
    await expectResponse(
      await editor().request('POST', path, ifMatch(validated.version)),
      'POST',
      path,
      500,
    );
    // The approval stands; approving again at the new version starts the workflow.
    const approved = await read(batch.id);
    expect(approved.status).toBe('approved');
    const before = processing.length;
    await expectResponse(
      await editor().request('POST', path, ifMatch(approved.version)),
      'POST',
      path,
      200,
    );
    expect(processing.slice(before)).toEqual([{ batchId: batch.id, version: approved.version }]);

    // Once the workflow runs the batch, a repeat is a plain no-op.
    await api.db
      .update(ingestBatches)
      .set({ status: 'running' })
      .where(eq(ingestBatches.id, batch.id));
    const running = await read(batch.id);
    await expectResponse(
      await editor().request('POST', path, ifMatch(running.version)),
      'POST',
      path,
      200,
    );
    expect(processing.length).toBe(before + 1);
  });

  it('sends a valid batch back to created when more uploads are requested', async () => {
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode([HEADER, 'R1,R1-1,r1.tif,A,Reopened'].join('\r\n')),
    );
    objects.set(batchFileKey(batch.id, 'r1.tif'), TIFF);
    expect((await validate(batch.id)).status).toBe('valid');
    const path = `/batches/${batch.id}/uploads`;
    await expectResponse(
      await editor().request('POST', path, {
        body: { files: [{ path: 'r2.tif', contentType: 'image/tiff', size: 10 }] },
      }),
      'POST',
      path,
      200,
    );
    expect((await read(batch.id)).status).toBe('created');
  });

  it('keeps a valid batch valid when signing fails', async () => {
    const batch = await create();
    objects.set(
      batchSheetKey(batch.id),
      new TextEncoder().encode([HEADER, 'K1,K1-1,k1.tif,A,Kept'].join('\r\n')),
    );
    objects.set(batchFileKey(batch.id, 'k1.tif'), TIFF);
    const validated = await validate(batch.id);
    failNext.sign = true;
    const path = `/batches/${batch.id}/uploads`;
    await expectResponse(
      await editor().request('POST', path, { body: { sheet: { size: 5 } } }),
      'POST',
      path,
      500,
    );
    expect(await read(batch.id)).toMatchObject({ status: 'valid', version: validated.version });
  });

  it('ends the run when the validator cannot be started, so validating again works', async () => {
    const batch = await create();
    failNext.invoke = true;
    const path = `/batches/${batch.id}/validate`;
    await expectResponse(await editor().request('POST', path), 'POST', path, 500);
    expect(await read(batch.id)).toMatchObject({
      status: 'invalid',
      issues: [{ code: 'validator-error' }],
    });
    expect((await validate(batch.id)).issues).toEqual([
      expect.objectContaining({ code: 'sheet-missing' }),
    ]);
  });

  it('refuses to approve a batch whose accession numbers another batch took meanwhile', async () => {
    const sheet = [HEADER, 'C1,C1-1,c1.tif,A,Contested'].join('\r\n');
    const [a, b] = [await create('A'), await create('B')];
    for (const batch of [a, b]) {
      objects.set(batchSheetKey(batch.id), new TextEncoder().encode(sheet));
      objects.set(batchFileKey(batch.id, 'c1.tif'), TIFF);
    }
    const [va, vb] = [await validate(a.id), await validate(b.id)];
    expect([va.status, vb.status]).toEqual(['valid', 'valid']);
    const approve = (batch: BatchBody) =>
      editor().request('POST', `/batches/${batch.id}/approve`, {
        headers: { 'if-match': `"${batch.version}"` },
      });
    await expectResponse(await approve(va), 'POST', `/batches/${a.id}/approve`, 200);
    const refused = await expectResponse<{ type: string; detail: string }>(
      await approve(vb),
      'POST',
      `/batches/${b.id}/approve`,
      409,
    );
    expect(refused).toMatchObject({ type: 'urn:cdl:problem:conflict' });
    expect(refused.detail).toContain('C1');
  });

  it('records a missing sheet as a batch issue', async () => {
    const batch = await create();
    expect(await validate(batch.id)).toMatchObject({
      status: 'invalid',
      issues: [{ code: 'sheet-missing' }],
    });
  });

  it('pages rows in sheet order', async () => {
    const batch = await create();
    const lines = Array.from({ length: 5 }, (_, i) => `P${i},P${i}-1,p${i}.tif,A,Row ${i}`);
    objects.set(batchSheetKey(batch.id), new TextEncoder().encode([HEADER, ...lines].join('\r\n')));
    for (let i = 0; i < 5; i++) objects.set(batchFileKey(batch.id, `p${i}.tif`), TIFF);
    await validate(batch.id);
    const path = `/batches/${batch.id}/rows`;
    const first = await expectResponse<RowsBody>(
      await viewer().request('GET', `${path}?limit=3`),
      'GET',
      path,
      200,
    );
    expect(first.items.map((row) => row.row)).toEqual([2, 3, 4]);
    const second = await expectResponse<RowsBody>(
      await viewer().request('GET', `${path}?limit=3&cursor=${first.nextCursor ?? ''}`),
      'GET',
      path,
      200,
    );
    expect(second.items.map((row) => row.row)).toEqual([5, 6]);
    expect(second.nextCursor).toBeNull();
    await expectResponse(await viewer().request('GET', `${path}?cursor=bogus`), 'GET', path, 400);
  });
});

describe('without ingest configuration', () => {
  it('serves every other route, and fails only batch uploads and validation', async () => {
    const app = appFor(
      () => api.db,
      () => {
        throw new Error('Missing environment variable CDL_INGEST_BUCKET');
      },
    );
    const caller = callerFor(app, USERS.editor);
    expect((await caller.request('GET', '/me')).status).toBe(200);
    const created = await expectResponse<BatchBody>(
      await caller.request('POST', '/batches', { body: {} }),
      'POST',
      '/batches',
      201,
    );
    const path = `/batches/${created.id}/validate`;
    await expectResponse(await caller.request('POST', path), 'POST', path, 500);
  });
});

describe('awsIngestPorts', () => {
  const lambda = mockClient(LambdaClient);
  const sfn = mockClient(SFNClient);
  const STATE_MACHINE = 'arn:aws:states:us-east-1:123456789012:stateMachine:cdl-dev-x-ingest-batch';
  const ports = awsIngestPorts({
    s3: new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    }),
    lambda: new LambdaClient({ region: 'us-east-1' }),
    sfn: new SFNClient({ region: 'us-east-1' }),
    bucket: 'cdl-dev-x-ingest-123456789012',
    validatorFunction: 'cdl-dev-x-ingest-validate',
    stateMachineArn: STATE_MACHINE,
  });

  it('signs a 15-minute PUT whose signature covers content type and length', async () => {
    const { url, headers } = await ports.signUpload({
      key: 'batches/b/files/box 1/a.tif',
      contentType: 'image/tiff',
      size: 42,
    });
    const parsed = new URL(url);
    expect(parsed.hostname).toBe('cdl-dev-x-ingest-123456789012.s3.us-east-1.amazonaws.com');
    expect(parsed.pathname).toBe('/batches/b/files/box%201/a.tif');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect([...parsed.searchParams.keys()].some((key) => key.includes('checksum'))).toBe(false);
    expect(headers).toEqual({ 'content-type': 'image/tiff' });
  });

  it('invokes the validator asynchronously with the run', async () => {
    lambda.on(InvokeCommand).resolves({ StatusCode: 202 });
    await ports.requestValidation({ batchId: MISSING_ID, version: 2 });
    const input = lambda.commandCalls(InvokeCommand)[0]?.args[0].input;
    expect(input).toMatchObject({
      FunctionName: 'cdl-dev-x-ingest-validate',
      InvocationType: 'Event',
    });
    expect(JSON.parse(new TextDecoder().decode(input?.Payload as Uint8Array))).toEqual({
      batchId: MISSING_ID,
      version: 2,
    });
    lambda.on(InvokeCommand).resolves({ StatusCode: 500 });
    await expect(ports.requestValidation({ batchId: MISSING_ID, version: 2 })).rejects.toThrow(
      '500',
    );
  });

  it('starts one execution per approved version and treats an existing one as started', async () => {
    sfn.on(StartExecutionCommand).resolves({ executionArn: `${STATE_MACHINE}:x` });
    await ports.startProcessing({ batchId: MISSING_ID, version: 7 });
    expect(sfn.commandCalls(StartExecutionCommand)[0]?.args[0].input).toEqual({
      stateMachineArn: STATE_MACHINE,
      name: `${MISSING_ID}-v7`,
      input: JSON.stringify({ batchId: MISSING_ID }),
    });
    sfn
      .on(StartExecutionCommand)
      .rejects(new ExecutionAlreadyExists({ message: 'exists', $metadata: {} }));
    await expect(
      ports.startProcessing({ batchId: MISSING_ID, version: 7 }),
    ).resolves.toBeUndefined();
    sfn.on(StartExecutionCommand).rejects(new Error('AccessDenied'));
    await expect(ports.startProcessing({ batchId: MISSING_ID, version: 7 })).rejects.toThrow(
      'AccessDenied',
    );
  });
});
