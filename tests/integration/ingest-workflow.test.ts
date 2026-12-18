import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DescribeExecutionCommand,
  DescribeMapRunCommand,
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  ListMapRunsCommand,
  SFNClient,
  TestStateCommand,
} from '@aws-sdk/client-sfn';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpIngest, waitForProcessing } from './support/ingest.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S5b against a deployed stage: an approved 5-row batch runs through the IngestBatch
 * workflow (Distributed Map of Standard ProcessFileSet children) and ends
 * `completed_with_errors` because one TIFF is corrupt; the masters are verified copies, the
 * pyramids serve IIIF tiles through CloudFront; approving again starts nothing; TestState checks
 * the media-kind Choice and replays a finished step (file_set_steps idempotency).
 *
 * The batch, its works, objects and the throwaway users are run-scoped and deleted afterwards.
 */

const stage = stageUnderTest();
const run = `it${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const fixtures = join(import.meta.dirname, '..', '..', 'packages', 'ingest', 'test', 'fixtures');
const read = (name: string) => new Uint8Array(readFileSync(join(fixtures, name)));
const TIFF = read('tiny.tif');
const JPEG = read('tiny.jpg');
const PNG = read('tiny.png');
/** tiny.tif with its strip overwritten: sniffs as TIFF, cannot be decoded. */
const CORRUPT = (() => {
  const tiff = read('tiny.tif');
  tiff.fill(0xff, 8, 72);
  return tiff;
})();

const s3 = new S3Client(awsClientConfig);
const sfn = new SFNClient(awsClientConfig);
let session: AdminApiSession;
let stateMachineArn: string;
let distribution: string;
const batchIds: string[] = [];

interface Batch {
  id: string;
  status: string;
  version: number;
  rowCount: number;
  okCount: number;
  errorCount: number;
}
interface Rows {
  items: {
    row: number;
    status: string;
    errors: { code: string; message: string }[];
    workId: string | null;
    fileSetId: string | null;
  }[];
}
interface Upload {
  url: string;
  headers: Record<string, string>;
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  const [ingest, edge] = await Promise.all([
    stackOutputs(stage, 'Ingest'),
    stackOutputs(stage, 'Edge'),
  ]);
  stateMachineArn = required(ingest, 'IngestStateMachineArn');
  distribution = required(edge, 'DistributionDomainName');
  await session.db.execute(sql`select 1`);
}, 180_000);

afterAll(async () => {
  await cleanUpIngest(session, run, batchIds);
  await session.close();
}, 300_000);

async function uploadBatch(sheet: string, files: Record<string, [string, Uint8Array]>) {
  const created = await session.call('editor', 'POST', '/batches', { body: { label: run } });
  expect(created.status, created.text).toBe(201);
  const batch = created.json() as Batch;
  batchIds.push(batch.id);
  const sheetBytes = new TextEncoder().encode(sheet);
  const entries = Object.entries(files);
  const signed = await session.call('editor', 'POST', `/batches/${batch.id}/uploads`, {
    body: {
      sheet: { size: sheetBytes.byteLength },
      files: entries.map(([path, [contentType, body]]) => ({
        path,
        contentType,
        size: body.byteLength,
      })),
    },
  });
  expect(signed.status, signed.text).toBe(200);
  const uploads = signed.json() as { sheet: Upload; files: Upload[] };
  const puts: [Upload, Uint8Array][] = [
    [uploads.sheet, sheetBytes],
    ...uploads.files.map(
      (u, i) => [u, entries[i]?.[1][1] ?? new Uint8Array()] as [Upload, Uint8Array],
    ),
  ];
  for (const [target, body] of puts) {
    const put = await fetch(target.url, { method: 'PUT', headers: target.headers, body });
    expect(put.status, await put.text()).toBe(200);
  }
  const started = await session.call('editor', 'POST', `/batches/${batch.id}/validate`);
  expect(started.status, started.text).toBe(202);
  for (const deadline = Date.now() + 150_000; ;) {
    const current = (await session.call('viewer', 'GET', `/batches/${batch.id}`)).json() as Batch;
    if (current.status !== 'validating') {
      expect(current.status, JSON.stringify(current)).toBe('valid');
      return current;
    }
    if (Date.now() > deadline) throw new Error('still validating');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

const HEADER = 'work_accession_number,file_accession_number,filename,role,label,titleInfo.title';

describe('the IngestBatch workflow on the deployed stack', () => {
  let batch: Batch;
  let finished: Batch;
  let rows: Rows['items'];

  it('processes an approved 5-row batch to completed_with_errors (one corrupt TIFF)', async () => {
    batch = await uploadBatch(
      [
        HEADER,
        `${run}-W1,${run}-F1,w1/front.tif,A,Front,A work with three files`,
        `${run}-W1,${run}-F2,w1/back.jpg,A,Back,`,
        `${run}-W1,${run}-F3,w1/master.tif,P,Master,`,
        `${run}-W2,${run}-F4,w2.png,A,,A PNG work`,
        `${run}-W3,${run}-F5,w3.tif,A,,A corrupt TIFF`,
      ].join('\r\n'),
      {
        'w1/front.tif': ['image/tiff', TIFF],
        'w1/back.jpg': ['image/jpeg', JPEG],
        'w1/master.tif': ['image/tiff', TIFF],
        'w2.png': ['image/png', PNG],
        'w3.tif': ['image/tiff', CORRUPT],
      },
    );
    const approved = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${batch.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    finished = await waitForProcessing<Batch>(session, batch.id);
    expect(finished).toMatchObject({
      status: 'completed_with_errors',
      rowCount: 5,
      okCount: 4,
      errorCount: 1,
    });
    rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(rows.map((r) => r.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'failed',
    ]);
    expect(rows[4]?.errors.map((e) => e.code)).toEqual(['image-unreadable']);
    expect(new Set(rows.map((r) => r.workId)).size).toBe(3);
  });

  it('ran one execution whose Distributed Map wrote its results', async () => {
    const [record] = rowsOf<{ sfn_arn: string; report_key: string }>(
      await session.db.execute(
        sql`select sfn_arn, report_key from ingest_batches where id = ${batch.id}::uuid`,
      ),
    );
    const execution = await sfn.send(
      new DescribeExecutionCommand({ executionArn: record?.sfn_arn }),
    );
    expect(execution).toMatchObject({
      status: 'SUCCEEDED',
      name: `${batch.id}-v${batch.version + 1}`,
    });
    const { mapRuns } = await sfn.send(new ListMapRunsCommand({ executionArn: record?.sfn_arn }));
    const mapRun = await sfn.send(
      new DescribeMapRunCommand({ mapRunArn: mapRuns?.[0]?.mapRunArn }),
    );
    expect(mapRun).toMatchObject({
      status: 'SUCCEEDED',
      maxConcurrency: 10,
      toleratedFailurePercentage: 100,
      itemCounts: expect.objectContaining({ total: 5, succeeded: 4, failed: 1 }) as object,
    });
    const report = await s3.send(
      new HeadObjectCommand({
        Bucket: required(session.data, 'ArtifactsBucketName'),
        Key: record?.report_key,
      }),
    );
    expect(report.ContentLength).toBeGreaterThan(0);
  });

  it('wrote verified masters and pyramids that CloudFront serves as IIIF images', async () => {
    const sets = rowsOf<{
      id: string;
      role: string;
      status: string;
      sha256: string;
      master_key: string;
      pyramid_key: string | null;
      width: number | null;
    }>(
      await session.db.execute(sql`
        select f.id, f.role, f.status, f.sha256, f.master_key, f.pyramid_key, f.width
        from file_sets f join works w on w.id = f.work_id
        where w.accession_number like ${`${run}%`} order by f.accession_number`),
    );
    expect(sets.map((f) => [f.role, f.status, f.pyramid_key !== null])).toEqual([
      ['A', 'complete', true],
      ['A', 'complete', true],
      ['P', 'complete', false],
      ['A', 'complete', true],
      ['A', 'failed', false],
    ]);
    const front = sets[0];
    if (!front) throw new Error('no file sets');
    expect(front.sha256).toBe(createHash('sha256').update(TIFF).digest('hex'));
    const master = await s3.send(
      new HeadObjectCommand({
        Bucket: required(session.data, 'MastersBucketName'),
        Key: front.master_key,
        ChecksumMode: 'ENABLED',
      }),
    );
    expect(Buffer.from(master.ChecksumSHA256 ?? '', 'base64').toString('hex')).toBe(front.sha256);
    expect(master.Metadata).toMatchObject({ 'cdl-sha256': front.sha256 });
    const pyramid = await s3.send(
      new HeadObjectCommand({
        Bucket: required(session.data, 'DerivativesBucketName'),
        Key: front.pyramid_key ?? '',
      }),
    );
    expect(pyramid.Metadata).toEqual({
      'iiif-width': '16',
      'iiif-height': '12',
      'iiif-pages': '1',
      'iiif-tilesize': '256',
    });
    const info = await fetchWithRetry(`https://${distribution}/iiif/3/${front.id}/info.json`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ width: 16, height: 12 });
    const tile = await fetchWithRetry(
      `https://${distribution}/iiif/3/${front.id}/full/max/0/default.jpg`,
    );
    expect(tile.status).toBe(200);
    expect(tile.headers.get('content-type')).toBe('image/jpeg');
  });

  it('treats approving again as a no-op: no second execution, nothing changes', async () => {
    const again = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${finished.version}"`,
    });
    expect(again.status, again.text).toBe(200);
    expect(again.json()).toMatchObject({
      status: 'completed_with_errors',
      version: finished.version,
    });
    const { executions } = await sfn.send(new ListExecutionsCommand({ stateMachineArn }));
    expect((executions ?? []).filter((e) => e.name?.startsWith(batch.id))).toHaveLength(1);
  });

  it('checks the media-kind Choice and replays a finished step with TestState', async () => {
    const machine = await sfn.send(new DescribeStateMachineCommand({ stateMachineArn }));
    const definition = JSON.parse(machine.definition ?? '{}') as {
      States: Record<string, { ItemProcessor?: { States: Record<string, unknown> } }>;
    };
    const child = definition.States['ProcessFileSets']?.ItemProcessor?.States ?? {};
    const choice = JSON.stringify(child['MediaKind']);
    const next = async (input: object) =>
      (await sfn.send(new TestStateCommand({ definition: choice, input: JSON.stringify(input) })))
        .nextState;
    expect(await next({ role: 'A', workType: 'image' })).toBe('Pyramid');
    expect(await next({ role: 'A', workType: 'document' })).toBe('SplitPdf');
    expect(await next({ role: 'P', workType: 'image' })).toBe('Finalize');
    expect(await next({ role: 'P', workType: 'document' })).toBe('Finalize');

    // The mime step of a finished file set returns its recorded result and counts no attempt.
    const [item] = rowsOf<Record<string, unknown>>(
      await session.db.execute(sql`
        select r.row_number as "row", r.work_id as "workId", r.file_set_id as "fileSetId",
               f.role, 'image' as "workType", r.data->'file'->>'key' as "key",
               r.data->'file'->>'etag' as "etag", (r.data->'file'->>'size')::int as "size",
               r.data->'file'->>'mime' as "mime", 'curator' as "actor"
        from ingest_rows r join file_sets f on f.id = r.file_set_id
        where r.batch_id = ${batch.id}::uuid and r.row_number = 2`),
    );
    const mime = { ...(child['Mime'] as object), End: true } as Record<string, unknown>;
    delete mime['Next'];
    const result = await sfn.send(
      new TestStateCommand({
        definition: JSON.stringify(mime),
        roleArn: machine.roleArn,
        input: JSON.stringify({ ...item, batchId: batch.id }),
      }),
    );
    expect(result.status, result.error ?? result.cause).toBe('SUCCEEDED');
    expect(JSON.parse(result.output ?? '{}')).toMatchObject({
      results: { mime: { mime: 'image/tiff' } },
    });
    const [attempts] = rowsOf<{ attempts: number }>(
      await session.db.execute(sql`
        select attempts from file_set_steps
        where file_set_id = ${String(item?.['fileSetId'])}::uuid and step = 'mime'`),
    );
    expect(attempts?.attempts).toBe(1);
  });
});
