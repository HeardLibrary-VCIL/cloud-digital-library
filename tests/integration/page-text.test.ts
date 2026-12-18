import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { textKey } from '../../packages/iiif-image/src/pairtree.js';
import {
  SCANNED_LINES,
  scannedPdf,
  threePagePdf,
} from '../../packages/ingest/test/pdf-fixtures.js';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpIngest, uploadValidBatch, waitForProcessing } from './support/ingest.js';
import { awsClientConfig, stageUnderTest } from './support/stage.js';

/**
 * Slice S16e done-when (ADR 0036) against a deployed stage: a run-scoped batch of PDF document
 * works (the three-page PDF with a text layer, a photograph and a blank page; one scanned page;
 * a scanned book of 1,000 pages, `CDL_TEXT_BOOK_PAGES` to change it). The text layer is kept,
 * Textract reads the scanned pages live into canvas pixels, the Admin API serves the text, the
 * raw responses are kept privately, and the book's text costs at most $2 per 1,000 pages
 * (Textract per page, plus the page function's time and its Step Functions transitions, from
 * the page logs). Everything the run created is deleted afterwards (`CDL_KEEP_RUN=1` keeps it).
 */

const stage = stageUnderTest();
const run = `txt${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const BOOK_PAGES = Number(process.env['CDL_TEXT_BOOK_PAGES'] ?? '1000');
const TEXT =
  'The Colorado Chautauqua opened on the Fourth of July, 1898, with a lecture on the mountains.';

/** us-east-1 list prices (Price List API, 2026-10-11; plan §12). */
const PRICE = {
  textractPage: 1.5 / 1000,
  /** Lambda arm64, per GB-second. */
  lambdaGbSecond: 0.0000133334,
  /** Step Functions Standard, per state transition. */
  transition: 0.000025,
};
/** The page function's memory (ADR 0026, 0034). */
const PAGE_MEMORY_GB = 3008 / 1024;
/** Transitions of one RenderPages child (start, the task, its success, the end) and a margin. */
const TRANSITIONS_PER_PAGE = 5;

const s3 = new S3Client(awsClientConfig);
const logs = new CloudWatchLogsClient(awsClientConfig);
let session: AdminApiSession;
const batchIds: string[] = [];

interface Batch {
  id: string;
  status: string;
  version: number;
}
interface Rows {
  items: { status: string; errors: { code: string }[]; workId: string | null }[];
}
interface PageBody {
  seq: number;
  status: string;
  textEngine: string | null;
}
interface PageText {
  engine: string;
  text: string;
  words: [number, number, number, number, string, number][];
  confidence: number | null;
  width: number;
  height: number;
}
interface PageLog {
  fileSetId: string;
  textEngine: string | null;
  textWords: number;
  downloadMs: number;
  renderMs: number;
  pyramidMs: number;
  uploadMs: number;
  textMs: number;
  maxRssMb: number;
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
}, 180_000);

afterAll(async () => {
  if (process.env['CDL_KEEP_RUN'] === '1') {
    console.log(`kept run ${run}: batches ${batchIds.join(', ')}`);
  } else {
    await cleanUpIngest(session, run, batchIds);
  }
  await session.close();
}, 900_000);

const HEADER =
  'work_accession_number,file_accession_number,filename,role,label,titleInfo.title,work_type';

describe('PDF page text on the deployed stack', () => {
  let batch: Batch;
  let rows: Rows['items'];
  const startedAt = Date.now();
  const fileSetIds: string[] = [];

  const pagesOf = async (n: number) =>
    (
      (
        await session.call(
          'viewer',
          'GET',
          `/works/${rows[n]?.workId ?? ''}/file-sets/${fileSetIds[n] ?? ''}/pages`,
        )
      ).json() as { items: PageBody[] }
    ).items;
  const textOf = async (n: number, seq: number) => {
    const response = await session.call(
      'viewer',
      'GET',
      `/works/${rows[n]?.workId ?? ''}/file-sets/${fileSetIds[n] ?? ''}/pages/${seq}/text`,
    );
    expect(response.status, response.text).toBe(200);
    return response.json() as PageText;
  };

  it('processes the batch: every PDF completes with its text', async () => {
    batch = await uploadValidBatch(
      session,
      run,
      batchIds,
      [
        HEADER,
        `${run}-T1,${run}-TF1,three.pdf,A,,A text layer and two images,document`,
        `${run}-T2,${run}-TF2,scan.pdf,A,,A scanned page,document`,
        `${run}-T3,${run}-TF3,book.pdf,A,,A scanned book of ${BOOK_PAGES} pages,document`,
      ].join('\r\n'),
      {
        'three.pdf': ['application/pdf', await threePagePdf()],
        'scan.pdf': ['application/pdf', await scannedPdf()],
        'book.pdf': ['application/pdf', await scannedPdf(BOOK_PAGES)],
      },
    );
    const approved = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${batch.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    const finished = await waitForProcessing<Batch>(session, batch.id, 2_400_000);
    rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(rows.map((r) => [r.status, r.errors[0]?.code])).toEqual([
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
    ]);
    expect(finished.status).toBe('completed');
    for (const row of rows) {
      const [fileSet] = rowsOf<{ id: string }>(
        await session.db.execute(
          sql`select id from file_sets where work_id = ${row.workId}::uuid and role = 'A'`,
        ),
      );
      fileSetIds.push(fileSet?.id ?? '');
    }
  }, 2_700_000);

  it('keeps the text layer and has Textract read the photograph and the blank page', async () => {
    expect((await pagesOf(0)).map((p) => [p.seq, p.status, p.textEngine])).toEqual([
      [1, 'complete', 'pdf:text-layer'],
      [2, 'complete', 'textract:DetectDocumentText'],
      [3, 'complete', 'textract:DetectDocumentText'],
    ]);
    const layer = await textOf(0, 1);
    expect(layer).toMatchObject({ text: TEXT, confidence: null, width: 2550, height: 3300 });
    expect(layer.words).toHaveLength(TEXT.split(' ').length);
    expect((await textOf(0, 2)).words).toEqual([]);
  });

  it('reads a scanned page live into canvas pixels and keeps the raw response', async () => {
    const scan = await textOf(1, 1);
    expect(scan.engine).toBe('textract:DetectDocumentText');
    expect(scan.text.split('\n')).toEqual(SCANNED_LINES);
    expect(scan.confidence).toBeGreaterThan(95);
    const [x, y, , , word] = scan.words[0] ?? [];
    expect(word).toBe('CHAUTAUQUA');
    // Drawn at x = 72 pt of 612 on the 2,550 px canvas: about 300 px.
    expect(Math.abs((x ?? 0) - 300)).toBeLessThan(15);
    expect(y).toBeGreaterThan(300);
    for (const [wx, wy, ww, wh] of scan.words) {
      expect(wx + ww).toBeLessThanOrEqual(scan.width);
      expect(wy + wh).toBeLessThanOrEqual(scan.height);
    }
    const raw = await s3.send(
      new HeadObjectCommand({
        Bucket: required(session.data, 'DerivativesBucketName'),
        Key: textKey(fileSetIds[1] ?? '', 1),
      }),
    );
    expect(raw.ContentType).toBe('application/json');
  });

  it('read every page of the book and recorded the text step', async () => {
    const pages = await pagesOf(2);
    expect(pages).toHaveLength(Math.min(BOOK_PAGES, 500));
    expect(pages.every((p) => p.textEngine === 'textract:DetectDocumentText')).toBe(true);
    expect((await textOf(2, BOOK_PAGES)).text.split('\n')).toEqual(SCANNED_LINES);
    const [step] = rowsOf<{ output: string }>(
      await session.db.execute(
        sql`select output::text as output from file_set_steps where file_set_id = ${fileSetIds[2]}::uuid and step = 'text'`,
      ),
    );
    expect(JSON.parse(step?.output ?? '{}')).toMatchObject({
      pages: BOOK_PAGES,
      ocr: BOOK_PAGES,
      none: 0,
    });
  });

  it('costs at most $2 per 1,000 pages of OCR', async () => {
    const book = fileSetIds[2] ?? '';
    const logged: PageLog[] = [];
    for (const deadline = Date.now() + 300_000; ;) {
      logged.length = 0;
      let token: string | undefined;
      do {
        const page = await logs.send(
          new FilterLogEventsCommand({
            logGroupName: `/cdl-${stage}/lambda/ingest-pdf-page`,
            startTime: startedAt - 60_000,
            filterPattern: `{ $.message = "Page rendered" && $.fileSetId = "${book}" }`,
            nextToken: token,
          }),
        );
        for (const event of page.events ?? []) {
          logged.push(JSON.parse(event.message ?? '{}') as PageLog);
        }
        token = page.nextToken;
      } while (token !== undefined);
      if (logged.length >= BOOK_PAGES || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
    expect(logged).toHaveLength(BOOK_PAGES);
    const ocrPages = logged.filter((p) => p.textEngine === 'textract:DetectDocumentText').length;
    const seconds =
      logged.reduce(
        (sum, p) => sum + p.downloadMs + p.renderMs + p.pyramidMs + p.uploadMs + p.textMs,
        0,
      ) / 1000;
    const cost = {
      textract: ocrPages * PRICE.textractPage,
      lambda: seconds * PAGE_MEMORY_GB * PRICE.lambdaGbSecond,
      stepFunctions: BOOK_PAGES * TRANSITIONS_PER_PAGE * PRICE.transition,
    };
    const total = cost.textract + cost.lambda + cost.stepFunctions;
    const per1000 = (total / BOOK_PAGES) * 1000;
    const textSeconds = logged.reduce((sum, p) => sum + p.textMs, 0) / 1000;
    console.log(
      `book of ${BOOK_PAGES} pages: ${ocrPages} read by Textract; page function ${seconds.toFixed(0)} s ` +
        `(text ${textSeconds.toFixed(0)} s), peak RSS ${Math.max(...logged.map((p) => p.maxRssMb))} MB; ` +
        `cost ${JSON.stringify(cost)}; $${per1000.toFixed(2)} per 1,000 pages`,
    );
    expect(ocrPages).toBe(BOOK_PAGES);
    expect(per1000).toBeLessThanOrEqual(2);
  }, 600_000);
});
