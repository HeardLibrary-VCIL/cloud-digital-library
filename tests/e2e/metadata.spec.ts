import { expect, test, type Browser, type Page } from '@playwright/test';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openAdminApiSession, type AdminApiSession } from '../integration/support/admin-api.js';
import { cleanUpIngest } from '../integration/support/ingest.js';
import { cleanUpMetadataJobs } from '../integration/support/metadata-jobs.js';
import type { StaffUser } from '../integration/support/staff.js';
import { expectAccessible, run, setUp, signIn, watch, type Fixture } from './support.js';

/**
 * Slice S9 in a real browser (build plan §6.13): the batch screens upload a sheet and a TIFF
 * straight to S3 with presigned URLs (the ingest bucket's CORS and the UI's CSP must allow it),
 * validate, approve and follow processing; the exports screen downloads a formula-safe CSV; the
 * imports screen uploads the edited sheet and the work changes. axe on every new screen, and no
 * CSP violation or console error anywhere.
 */

test.describe.configure({ mode: 'serial' });

const TIFF = readFileSync(
  join(import.meta.dirname, '..', '..', 'packages', 'ingest', 'test', 'fixtures', 'tiny.tif'),
);
const TITLE = `=Ingested in the browser ${run}`;
/** A folder to choose with the folder picker (inside the ignored .cache, removed afterwards). */
const FOLDER = join(import.meta.dirname, '..', '..', '.cache', `e2e-${run}`, 'batch');
const FILE = `${run}-0001.tif`;

let fixture: Fixture;
let session: AdminApiSession;
let page: Page;
let problems: string[];
let batchId: string | undefined;
let exported: string;

async function open(browser: Browser, user: StaffUser, path: string): Promise<Page> {
  const context = await browser.newContext({ acceptDownloads: true });
  const opened = await context.newPage();
  problems = watch(opened).problems;
  await signIn(opened, fixture, user, path);
  return opened;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  fixture = await setUp();
  // Cleanup of ingest records and job files reuses the integration tests' helpers.
  session = await openAdminApiSession(fixture.stage, `${run}api`);
  page = await open(browser, fixture.users.editor, '/batches');
  mkdirSync(join(FOLDER, 'scans'), { recursive: true });
  writeFileSync(join(FOLDER, 'scans', FILE), TIFF);
});

test.afterAll(async () => {
  test.setTimeout(300_000);
  await page.context().close();
  await cleanUpMetadataJobs(session, run);
  await cleanUpIngest(session, run, batchId !== undefined ? [batchId] : []);
  await session.close();
  await fixture.cleanup();
  rmSync(join(FOLDER, '..'), { recursive: true, force: true });
});

test.afterEach(() => {
  expect(problems, 'browser problems').toEqual([]);
});

test('an editor uploads a sheet and a TIFF, validates, approves and watches it ingest', async () => {
  test.setTimeout(600_000);
  await expect(page.getByRole('heading', { name: 'Batches', level: 1 })).toBeVisible();
  await expectAccessible(page, 'batches list');

  await page.getByRole('button', { name: 'Create batch' }).click();
  await page.getByLabel('Label').fill(`e2e ${run}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { name: `e2e ${run}`, level: 1 })).toBeVisible();
  batchId = new URL(page.url()).pathname.split('/').at(-1);

  const sheet = [
    'work_accession_number,file_accession_number,filename,role,label,titleInfo.title',
    `${run}-w1,${run}-f1,scans/${FILE},A,Front,"${TITLE}"`,
  ].join('\r\n');
  await page.getByLabel('Choose sheet').setInputFiles({
    name: 'sheet.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(sheet),
  });
  await page.getByLabel('Choose files').setInputFiles({
    name: FILE,
    mimeType: 'image/tiff',
    buffer: TIFF,
  });
  // A single file lands at the top level; this sheet names a subfolder, so the first validation
  // fails with a per-row error that names the missing file.
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByText(/Uploaded the sheet and 1 file/)).toBeVisible();
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Rows' }).getByText('was not uploaded to this batch'),
  ).toBeVisible({ timeout: 120_000 });
  await expectAccessible(page, 'invalid batch');

  // The folder picker: paths below the chosen folder are the filename values.
  await page.getByLabel('Folder of files').setInputFiles(FOLDER);
  await expect(
    page.getByRole('table', { name: 'Chosen files' }).getByText(`scans/${FILE}`),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByText(/Uploaded 1 file/)).toBeVisible();
  await page.getByRole('button', { name: 'Validate again' }).click();
  await expect(page.getByText('The batch is valid')).toBeVisible({ timeout: 120_000 });
  await expectAccessible(page, 'valid batch');

  await page.getByRole('button', { name: 'Approve and ingest' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('The file was ingested.').first()).toBeVisible({ timeout: 480_000 });
  await expect(page.getByRole('link', { name: `${run}-w1` })).toBeVisible();
  await expectAccessible(page, 'completed batch');
});

test('the editor exports the search results as CSV and downloads a formula-safe sheet', async () => {
  test.setTimeout(300_000);
  await page.getByRole('link', { name: 'Works', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search works' }).fill(run);
  await page.getByRole('link', { name: 'Export results' }).click();
  await expect(page.getByRole('heading', { name: 'Exports', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Keywords', { exact: true })).toHaveValue(run);
  await expectAccessible(page, 'exports');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const downloadButton = page.getByRole('button', { name: /^Download cdl-works-/ }).first();
  await expect(downloadButton).toBeVisible({ timeout: 180_000 });
  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
  expect(download.suggestedFilename()).toMatch(/^cdl-works-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.csv$/);
  exported = readFileSync(await download.path(), 'utf8');
  expect(exported.startsWith('\uFEFFid,version,accession_number,')).toBe(true);
  const rows = parse<Record<string, string>>(exported, { bom: true, columns: true });
  const ingested = rows.find((row) => row['accession_number'] === `${run}-w1`);
  // Formula injection: the title starting with "=" is exported behind an apostrophe.
  expect(ingested?.['titleInfo.title']).toBe(`'${TITLE}`);
  expect(rows.map((row) => row['accession_number']).sort()).toEqual([`${run}-seeded`, `${run}-w1`]);
});

test('the editor imports the edited sheet and the work changes, with a new version', async () => {
  test.setTimeout(300_000);
  const rows = parse<Record<string, string>>(exported, { bom: true, columns: true });
  const edited = stringify(
    rows.map((row) =>
      row['accession_number'] === `${run}-w1`
        ? { ...row, 'titleInfo.title': `Edited in a spreadsheet ${run}` }
        : row,
    ),
    { header: true, record_delimiter: '\r\n' },
  );
  await page.getByRole('link', { name: 'Imports', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Imports', level: 1 })).toBeVisible();
  await expectAccessible(page, 'imports');
  await page.getByLabel('Choose sheet').setInputFiles({
    name: 'edited.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(edited),
  });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('Import completed')).toBeVisible({ timeout: 180_000 });
  await expect(page.getByText(/1 work was updated/)).toBeVisible();
  await expect(page.getByText('1 → 2')).toBeVisible();
  await expectAccessible(page, 'completed import');

  await page.getByRole('link', { name: `${run}-w1` }).click();
  await expect(
    page.getByRole('heading', { name: `Edited in a spreadsheet ${run}`, level: 1 }),
  ).toBeVisible();
  await expect(page.getByText('Version 2')).toBeVisible();
});

test('a viewer may export but not create batches or import', async ({ browser }) => {
  const viewer = await open(browser, fixture.users.viewer, '/batches');
  try {
    await expect(viewer.getByRole('heading', { name: 'Batches', level: 1 })).toBeVisible();
    await expect(viewer.getByRole('button', { name: 'Create batch' })).toHaveCount(0);
    await viewer.getByRole('link', { name: 'Imports', exact: true }).click();
    await expect(viewer.getByRole('heading', { name: 'Imports', level: 1 })).toBeVisible();
    await expect(viewer.getByText('Import edited metadata')).toHaveCount(0);
    await viewer.getByRole('link', { name: 'Exports', exact: true }).click();
    await expect(viewer.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
  } finally {
    await viewer.context().close();
  }
});
