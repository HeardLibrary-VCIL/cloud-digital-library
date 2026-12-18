import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DescribeExecutionCommand,
  DescribeMapRunCommand,
  ListExecutionsCommand,
  ListMapRunsCommand,
  SFNClient,
} from '@aws-sdk/client-sfn';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bookPdf,
  corruptPdf,
  encryptedPdf,
  posterPdf,
  threePagePdf,
} from '../../packages/ingest/test/pdf-fixtures.js';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpIngest, uploadValidBatch, waitForProcessing } from './support/ingest.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S16d done-when (ADR 0034) against a deployed stage: a run-scoped batch of PDF document
 * works (a three-page PDF with a text layer, a scan and a rotated page; a 300-page synthetic
 * book; a 100-megapixel poster page; a password-protected and a corrupt PDF) runs through
 * split, the nested RenderPages map and the cover. The book's manifest has a canvas per page,
 * reads as `paged` and passes the official presentation validator; page and cover images and
 * the download copy are served through CloudFront; the page function logged its memory within
 * the 3008 MB budget; the bad PDFs fail their rows with their codes; approving again is a
 * no-op. Everything the run created is deleted afterwards (`CDL_KEEP_RUN=1` keeps it, to look
 * at the work in a browser, and prints how to delete it).
 */

const stage = stageUnderTest();
const run = `pdf${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const BOOK_PAGES = 300;
/** The page function's memory (ADR 0026, 0034) and the share of it a page may use. */
const PAGE_MEMORY_MB = 3008;
const MEMORY_BUDGET_MB = Math.round(PAGE_MEMORY_MB * 0.85);

const s3 = new S3Client(awsClientConfig);
const sfn = new SFNClient(awsClientConfig);
const logs = new CloudWatchLogsClient(awsClientConfig);
let session: AdminApiSession;
let stateMachineArn: string;
let edge: string;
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
  items: { row: number; status: string; errors: { code: string }[]; workId: string | null }[];
}
interface FileSetBody {
  id: string;
  role: string;
  label: string | null;
  mediaKind: string | null;
  pageCount: number | null;
  hasImage: boolean;
  delivery: { download?: string };
}
interface Manifest {
  behavior?: string[];
  rendering?: { id: string; format: string }[];
  items: { id: string; label: { none: string[] }; items: { items: { body: Body }[] }[] }[];
}
interface Body {
  service: { id: string }[];
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  const [ingest, edgeOutputs] = await Promise.all([
    stackOutputs(stage, 'Ingest'),
    stackOutputs(stage, 'Edge'),
  ]);
  stateMachineArn = required(ingest, 'IngestStateMachineArn');
  edge = `https://${required(edgeOutputs, 'DistributionDomainName')}`;
  await session.db.execute(sql`select 1`);
}, 180_000);

afterAll(async () => {
  if (process.env['CDL_KEEP_RUN'] === '1') {
    console.log(`kept run ${run}: batches ${batchIds.join(', ')}`);
  } else {
    await cleanUpIngest(session, run, batchIds);
  }
  await session.close();
}, 600_000);

const HEADER =
  'work_accession_number,file_accession_number,filename,role,label,titleInfo.title,work_type';

describe('PDF document works on the deployed stack', () => {
  let batch: Batch;
  let finished: Batch;
  let rows: Rows['items'];
  const work = (n: number) => rows[n]?.workId ?? '';
  const startedAt = Date.now();

  it('processes the batch: three PDFs complete, the locked and corrupt ones fail', async () => {
    batch = await uploadValidBatch(
      session,
      run,
      batchIds,
      [
        HEADER,
        `${run}-D1,${run}-DF1,three.pdf,A,,A three-page PDF,document`,
        `${run}-D2,${run}-DF2,book.pdf,A,,A ${BOOK_PAGES}-page book,document`,
        `${run}-D3,${run}-DF3,poster.pdf,A,,A 100-megapixel page,document`,
        `${run}-D4,${run}-DF4,locked.pdf,A,,A password-protected PDF,document`,
        `${run}-D5,${run}-DF5,corrupt.pdf,A,,A corrupt PDF,document`,
      ].join('\r\n'),
      {
        'three.pdf': ['application/pdf', await threePagePdf()],
        'book.pdf': ['application/pdf', await bookPdf(BOOK_PAGES)],
        'poster.pdf': ['application/pdf', await posterPdf()],
        'locked.pdf': ['application/pdf', await encryptedPdf()],
        'corrupt.pdf': ['application/pdf', corruptPdf()],
      },
    );
    const approved = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${batch.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    finished = await waitForProcessing<Batch>(session, batch.id, 1_200_000);
    expect(finished).toMatchObject({ status: 'completed_with_errors', okCount: 3, errorCount: 2 });
    rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(rows.map((r) => [r.status, r.errors[0]?.code])).toEqual([
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
      ['failed', 'pdf-encrypted'],
      ['failed', 'pdf-unreadable'],
    ]);
  }, 1_500_000);

  it('rendered every page of the book in the nested RenderPages map', async () => {
    const [record] = rowsOf<{ sfn_arn: string }>(
      await session.db.execute(
        sql`select sfn_arn from ingest_batches where id = ${batch.id}::uuid`,
      ),
    );
    const execution = await sfn.send(
      new DescribeExecutionCommand({ executionArn: record?.sfn_arn }),
    );
    expect(execution.status).toBe('SUCCEEDED');
    const { mapRuns } = await sfn.send(new ListMapRunsCommand({ executionArn: record?.sfn_arn }));
    const outer = await sfn.send(new DescribeMapRunCommand({ mapRunArn: mapRuns?.[0]?.mapRunArn }));
    expect(outer.itemCounts).toMatchObject({ total: 5, succeeded: 3, failed: 2 });
    // The book's ProcessFileSet child ran its own map run over its pages.
    const children = await sfn.send(
      new ListExecutionsCommand({ mapRunArn: mapRuns?.[0]?.mapRunArn, maxResults: 100 }),
    );
    const totals: number[] = [];
    for (const child of children.executions ?? []) {
      const inner = await sfn.send(new ListMapRunsCommand({ executionArn: child.executionArn }));
      for (const mapRun of inner.mapRuns ?? []) {
        const described = await sfn.send(
          new DescribeMapRunCommand({ mapRunArn: mapRun.mapRunArn }),
        );
        expect(described).toMatchObject({ status: 'SUCCEEDED', maxConcurrency: 10 });
        expect(described.itemCounts?.failed).toBe(0);
        totals.push(described.itemCounts?.total ?? 0);
      }
    }
    expect(totals.sort((a, b) => a - b)).toEqual([1, 3, BOOK_PAGES]);
  });

  it('lists each PDF with its pages and download copy in the Admin API', async () => {
    const list = (await session.call('viewer', 'GET', `/works/${work(1)}/file-sets`)).json() as {
      items: FileSetBody[];
    };
    const pdf = list.items[0];
    expect(pdf).toMatchObject({ mediaKind: 'pdf', pageCount: BOOK_PAGES, hasImage: true });
    expect(pdf?.delivery.download).toMatch(new RegExp(`/${run}-DF2\\.pdf$`));
    const pages = (
      await session.call('viewer', 'GET', `/works/${work(1)}/file-sets/${pdf?.id ?? ''}/pages`)
    ).json() as { items: { seq: number; status: string; width: number }[]; nextCursor: null };
    expect(pages.items).toHaveLength(BOOK_PAGES);
    expect(pages.items.every((p) => p.status === 'complete' && p.width === 2550)).toBe(true);

    const download = await fetchWithRetry(`${edge}${pdf?.delivery.download ?? ''}`);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('application/pdf');
    expect(download.headers.get('content-disposition')).toBe(
      `attachment; filename="${run}-DF2.pdf"`,
    );
  });

  it('serves a paged manifest with a canvas per page that passes the presentation validator', async () => {
    for (const n of [0, 1]) {
      const patched = await session.call('viewer', 'GET', `/works/${work(n)}`);
      const version = (patched.json() as { version: number }).version;
      const published = await session.call('editor', 'PATCH', `/works/${work(n)}`, {
        ifMatch: `"${version}"`,
        body: { published: true, visibility: 'public' },
      });
      expect(published.status, published.text).toBe(200);
    }
    const url = `${edge}/api/v1/iiif/manifests/${work(1)}`;
    const manifest = (await (await fetchWithRetry(url)).json()) as Manifest;
    expect(manifest.behavior).toEqual(['paged']);
    expect(manifest.items).toHaveLength(BOOK_PAGES);
    expect(manifest.items.slice(0, 2).map((c) => c.label.none[0])).toEqual(['p. 1', 'p. 2']);
    expect(manifest.rendering?.[0]?.format).toBe('application/pdf');
    const three = (await (
      await fetchWithRetry(`${edge}/api/v1/iiif/manifests/${work(0)}`)
    ).json()) as Manifest;
    expect(three.items.map((c) => c.label.none[0])).toEqual(['i', '1', '2']);

    const page = manifest.items[BOOK_PAGES - 1]?.items[0]?.items[0]?.body.service[0]?.id ?? '';
    const info = await fetchWithRetry(`${page}/info.json`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ width: 2550, height: 3300 });
    const cover = await fetchWithRetry(`${edge}/iiif/3/${(await fileSetOf(1)).id}/info.json`);
    expect(cover.status).toBe(200);

    const validator = spawnSync(
      join(import.meta.dirname, '..', '..', 'scripts', 'presentation-validator.sh'),
      [url, `${edge}/api/v1/iiif/manifests/${work(0)}`],
      { encoding: 'utf8', timeout: 600_000 },
    );
    expect(validator.status, `${validator.stdout}\n${validator.stderr}`).toBe(0);
  }, 900_000);

  it('logged every page within the memory budget, the 100-megapixel page too', async () => {
    const pageLogs = `/cdl-${stage}/lambda/ingest-pdf-page`;
    const ids = await Promise.all([0, 1, 2].map(async (n) => (await fileSetOf(n)).id));
    const rendered: { fileSetId: string; megapixels: number; maxRssMb: number }[] = [];
    for (const deadline = Date.now() + 180_000; ;) {
      rendered.length = 0;
      let token: string | undefined;
      do {
        const page = await logs.send(
          new FilterLogEventsCommand({
            logGroupName: pageLogs,
            startTime: startedAt - 60_000,
            filterPattern: `{ $.message = "Page rendered" && $.batchId = "${batch.id}" }`,
            nextToken: token,
          }),
        );
        for (const event of page.events ?? []) {
          rendered.push(JSON.parse(event.message ?? '{}') as (typeof rendered)[number]);
        }
        token = page.nextToken;
      } while (token !== undefined);
      if (rendered.length >= BOOK_PAGES + 4 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    expect(rendered.length).toBeGreaterThanOrEqual(BOOK_PAGES + 4);
    const peak = Math.max(...rendered.map((r) => r.maxRssMb));
    const poster = rendered.find((r) => r.fileSetId === ids[2]);
    console.log(`page renders: ${rendered.length}, peak RSS ${peak} MB, poster`, poster);
    expect(poster?.megapixels).toBeGreaterThan(90);
    expect(peak).toBeLessThanOrEqual(MEMORY_BUDGET_MB);
  }, 300_000);

  it('treats approving again as a no-op', async () => {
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

  async function fileSetOf(n: number) {
    const [row] = rowsOf<{ id: string; pyramid_key: string }>(
      await session.db.execute(
        sql`select id, pyramid_key from file_sets where work_id = ${work(n)}::uuid and role = 'A'`,
      ),
    );
    if (row === undefined) throw new Error(`no file set for row ${n}`);
    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: required(session.data, 'DerivativesBucketName'),
        Key: row.pyramid_key,
      }),
    );
    expect(head.Metadata?.['iiif-width']).toBeDefined();
    return row;
  }
});
