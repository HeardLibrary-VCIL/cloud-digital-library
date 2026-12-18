import { parseMods } from '@cdl/domain';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { sql } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpMetadataJobs, waitForJob } from './support/metadata-jobs.js';
import { fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S9 against a deployed stage (build plan §6.13: "E2E export → edit → re-import updates N
 * works with revisions; formula-injection test"): the metadata-jobs function exports works as a
 * formula-safe CSV and as a MODS zip, and re-imports an edited sheet through a presigned upload,
 * updating exactly the changed works, each with a revision; stale and invalid sheets change
 * nothing. Also checks that browsers may upload to the ingest bucket from the stage's CloudFront
 * origin (CORS). Works, exports, imports, their files and the users are run-scoped and deleted.
 */

const stage = stageUnderTest();
const run = `it${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const FORMULA = '=HYPERLINK("https://evil.example","click me")';

let session: AdminApiSession;
let uiOrigin: string;
const works: { id: string; title: string }[] = [];
/** The run's exports and imports, for cleanup where existing staff create them (demo, share). */
const jobs = { exports: [] as string[], imports: [] as string[] };

interface ExportBody {
  id: string;
  status: string;
  workCount: number;
  fileName: string | null;
  downloadUrl: string | null;
  error: string | null;
}
interface ImportBody {
  id: string;
  status: string;
  rowCount: number;
  updatedCount: number;
  unchangedCount: number;
  errorCount: number;
  issues: { code: string }[];
}
interface CreatedImport {
  import: ImportBody;
  upload: { url: string; method: string; headers: Record<string, string> };
}
type Sheet = Record<string, string>[];

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  uiOrigin = new URL(required(await stackOutputs(stage, 'Edge'), 'AdminUiUrl')).origin;
  // Wake the writer (it may be auto-paused) so the tests measure behaviour, not resume.
  await session.db.execute(sql`select 1`);
  for (const [index, title] of [`Ridge one ${run}`, `Ridge two ${run}`, FORMULA].entries()) {
    const response = await session.call('editor', 'POST', '/works', {
      body: {
        accessionNumber: `${run}-${String(index + 1)}`,
        mods: {
          titleInfo: [{ title }],
          ...(index === 1 ? { note: [{ value: '@SUM(A1:A9)' }] } : {}),
        },
      },
    });
    expect(response.status, response.text).toBe(201);
    works.push({ id: (response.json() as { id: string }).id, title });
  }
}, 180_000);

afterAll(async () => {
  const removed = await cleanUpMetadataJobs(session, run, jobs);
  await session.db.execute(sql`delete from works where accession_number like ${`${run}%`}`);
  await session.close();
  expect(removed.exports).toBeGreaterThan(0);
}, 180_000);

async function exportOf(format: 'csv' | 'mods', selection: object): Promise<ExportBody> {
  const response = await session.call('viewer', 'POST', '/exports', {
    body: { format, selection },
  });
  expect(response.status, response.text).toBe(202);
  const { id } = response.json() as ExportBody;
  jobs.exports.push(id);
  return waitForJob<ExportBody>(session, `/exports/${id}`, ['queued', 'running']);
}

async function download(done: ExportBody): Promise<{ bytes: Uint8Array; headers: Headers }> {
  expect(done.status, done.error ?? '').toBe('completed');
  if (done.downloadUrl === null) throw new Error('no download URL');
  const response = await fetchWithRetry(done.downloadUrl);
  expect(response.status).toBe(200);
  return { bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
}

async function importSheet(rows: Sheet): Promise<ImportBody> {
  const csv = new TextEncoder().encode(
    stringify([Object.keys(rows[0] ?? {}), ...rows.map((row) => Object.values(row))], {
      record_delimiter: '\r\n',
    }),
  );
  const created = await session.call('editor', 'POST', '/metadata-imports', {
    body: { label: `${run} edits`, sheet: { size: csv.byteLength } },
  });
  expect(created.status, created.text).toBe(201);
  const { import: item, upload } = created.json() as CreatedImport;
  jobs.imports.push(item.id);
  const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: csv });
  expect(put.status, await put.text()).toBe(200);
  const started = await session.call('editor', 'POST', `/metadata-imports/${item.id}/start`);
  expect(started.status, started.text).toBe(202);
  return waitForJob<ImportBody>(session, `/metadata-imports/${item.id}`, [
    'validating',
    'applying',
  ]);
}

let exported: Sheet;

describe('CSV export', () => {
  it('writes the selected works as a formula-safe, BOM-prefixed sheet for download', async () => {
    const done = await exportOf('csv', { q: run });
    expect(done.workCount).toBe(3);
    const { bytes, headers } = await download(done);
    expect(headers.get('content-disposition')).toBe(
      `attachment; filename="${done.fileName ?? ''}"`,
    );
    expect(headers.get('content-type')).toBe('text/csv; charset=utf-8');
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    expect(text.startsWith('\uFEFFid,version,accession_number,')).toBe(true);
    exported = parse<Record<string, string>>(text, { bom: true, columns: true });
    expect(exported.map((row) => row['id'])).toEqual(works.map((w) => w.id));
    // Formula injection: every cell that could run as a formula starts with an apostrophe.
    expect(exported[2]?.['titleInfo.title']).toBe(`'${FORMULA}`);
    expect(exported[1]?.['note.value']).toBe("'@SUM(A1:A9)");
    for (const row of exported) {
      for (const cell of Object.values(row)) expect(cell).not.toMatch(/^[=+\-@\t\r]/);
    }
  });
});

describe('CSV re-import', () => {
  it('updates exactly the edited works, each with a revision, and undoes the formula quoting', async () => {
    const edited = exported.map((row, index) =>
      index === 0
        ? {
            ...row,
            'titleInfo.title': `Ridge one, revised ${run}`,
            'subject.kind': 'topic',
            'subject.value': 'Ridges',
          }
        : index === 1
          ? { ...row, 'originInfo.dateCreated': '1910/1915' }
          : row,
    );
    const done = await importSheet(edited);
    expect(done).toMatchObject({
      status: 'completed',
      rowCount: 3,
      updatedCount: 2,
      unchangedCount: 1,
      errorCount: 0,
    });

    for (const [index, work] of works.entries()) {
      const revisions = (
        await session.call('viewer', 'GET', `/works/${work.id}/revisions`)
      ).json() as {
        items: { version: number; createdBy: string }[];
      };
      expect(
        revisions.items.map((r) => r.version),
        work.title,
      ).toEqual(index < 2 ? [2, 1] : [1]);
    }
    const first = (await session.call('viewer', 'GET', `/works/${works[0]?.id ?? ''}`)).json() as {
      mods: Record<string, unknown>;
      updatedBy: string;
    };
    expect(first.mods).toEqual({
      titleInfo: [{ title: `Ridge one, revised ${run}` }],
      subject: [{ kind: 'topic', value: 'Ridges' }],
    });
    expect(first.updatedBy).toBe(session.usernameOf('editor'));
    const second = (await session.call('viewer', 'GET', `/works/${works[1]?.id ?? ''}`)).json() as {
      mods: Record<string, unknown>;
      yearStart: number;
    };
    expect(second).toMatchObject({ yearStart: 1910, mods: { note: [{ value: '@SUM(A1:A9)' }] } });
    const third = (await session.call('viewer', 'GET', `/works/${works[2]?.id ?? ''}`)).json() as {
      mods: { titleInfo: { title: string }[] };
      version: number;
    };
    expect(third.mods.titleInfo[0]?.title).toBe(FORMULA);
    expect(third.version).toBe(1);
  });

  it('refuses a stale sheet with per-row errors and changes nothing', async () => {
    // The original export again, now behind the edits above, with another edit of row 1.
    const stale = exported.map((row, index) =>
      index === 0 ? { ...row, 'titleInfo.title': 'Someone else’s edit' } : row,
    );
    const done = await importSheet(stale);
    expect(done).toMatchObject({ status: 'invalid', errorCount: 1, updatedCount: 0 });
    const rows = (
      await session.call('viewer', 'GET', `/metadata-imports/${done.id}/rows?status=invalid`)
    ).json() as { items: { row: number; errors: { code: string; column: string }[] }[] };
    expect(rows.items.map((r) => [r.row, r.errors[0]?.code, r.errors[0]?.column])).toEqual([
      [2, 'version-stale', 'version'],
    ]);
    const work = (await session.call('viewer', 'GET', `/works/${works[0]?.id ?? ''}`)).json() as {
      version: number;
    };
    expect(work.version).toBe(2);
  });

  it('reports invalid metadata by row and column', async () => {
    const done = await importSheet([
      {
        id: works[2]?.id ?? '',
        version: '1',
        'titleInfo.title': 'x',
        'originInfo.dateCreated': 'sometime',
      },
    ]);
    expect(done.status).toBe('invalid');
    const rows = (
      await session.call('viewer', 'GET', `/metadata-imports/${done.id}/rows`)
    ).json() as {
      items: { errors: { code: string; column: string }[] }[];
    };
    expect(rows.items[0]?.errors[0]).toMatchObject({
      code: 'metadata-invalid',
      column: 'originInfo.dateCreated',
    });
  });

  it('needs the editor role', async () => {
    const response = await session.call('viewer', 'POST', '/metadata-imports', {
      body: { sheet: { size: 10 } },
    });
    expect(response.status).toBe(403);
  });
});

describe('MODS zip export', () => {
  it('writes one valid MODS document per work, named by accession number', async () => {
    const done = await exportOf('mods', { workIds: works.map((w) => w.id) });
    const { bytes, headers } = await download(done);
    expect(headers.get('content-type')).toBe('application/zip');
    const entries = unzipSync(bytes);
    expect(Object.keys(entries).sort()).toEqual(
      works.map((_, i) => `${run}-${String(i + 1)}.xml`).sort(),
    );
    const titles = Object.values(entries).map((entry) => {
      const parsed = parseMods(strFromU8(entry));
      return parsed.ok ? parsed.record.titleInfo[0]?.title : parsed.errors;
    });
    expect(titles).toContain(FORMULA);
    expect(titles).toContain(`Ridge one, revised ${run}`);
  });
});

describe('browser uploads', () => {
  it('lets the stage UI origin PUT to the ingest bucket (CORS), and nobody else read it', async () => {
    const created = await session.call('editor', 'POST', '/metadata-imports', {
      body: { sheet: { size: 3 } },
    });
    const { import: item, upload } = created.json() as CreatedImport;
    jobs.imports.push(item.id);
    const preflight = await fetch(upload.url, {
      method: 'OPTIONS',
      headers: {
        origin: uiOrigin,
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(uiOrigin);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');

    const foreign = await fetch(upload.url, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' },
    });
    expect(foreign.status).toBe(403);

    // The signature pins the size: another length is refused.
    const wrong = await fetch(upload.url, {
      method: 'PUT',
      headers: upload.headers,
      body: new TextEncoder().encode('four'),
    });
    expect(wrong.status).toBe(403);
  });
});
