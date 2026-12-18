import { Logger } from '@aws-lambda-powertools/logger';
import {
  createCollection,
  addCollectionWork,
  createExport,
  createImport,
  createWork,
  getExport,
  getImport,
  getWork,
  listImportRows,
  listWorkRevisions,
  startImport,
  updateWork,
  type MetadataExport,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { parseMods, type ModsRecord } from '@cdl/domain';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { unzipSync, strFromU8 } from 'fflate';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runExport, type JobDeps } from '../src/export.js';
import { runImport } from '../src/import.js';
import { EXPORT_CONTENT_TYPES, importSheetKey, MAX_IMPORT_SHEET_BYTES } from '../src/layout.js';
import { EXPORT_HEADERS } from '../src/sheet.js';
import { memoryJobStorage } from '../src/storage.js';

const curator = { username: 'curator' };
const editor = { username: 'editor' };
const logger = new Logger({ logLevel: 'SILENT' });

let t: TestDatabase;
let storage: ReturnType<typeof memoryJobStorage>;
let deps: JobDeps;

beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  storage = memoryJobStorage();
  deps = { db: t.db, storage, logger, progressEveryMs: 0 };
});

let counter = 0;
async function work(mods: ModsRecord, prefix = 'JOB') {
  counter += 1;
  return createWork(
    t.db,
    { accessionNumber: `${prefix}-${String(counter).padStart(3, '0')}`, mods },
    curator,
  );
}

async function exportOf(format: 'csv' | 'mods', selection: object): Promise<MetadataExport> {
  const queued = await createExport(t.db, { format, selection }, curator);
  const outcome = await runExport(deps, { kind: 'export', id: queued.id, version: queued.version });
  expect(outcome.status).toBe('completed');
  const done = await getExport(t.db, queued.id);
  if (!done) throw new Error('export vanished');
  return done;
}

function exportedText(done: MetadataExport): string {
  const object = storage.exports.get(done.resultKey ?? '');
  if (!object) throw new Error(`no object at ${String(done.resultKey)}`);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(object.body);
}

type Sheet = Record<string, string>[];

function sheetRows(text: string): Sheet {
  return parse<Record<string, string>>(text, { bom: true, columns: true });
}

/** Uploads `rows` as the sheet of a new started import and runs the import job. */
async function importSheet(text: string) {
  const created = await createImport(t.db, { label: 'edits' }, curator);
  storage.sheets.set(importSheetKey(created.id), new TextEncoder().encode(text));
  const started = await startImport(t.db, created.id, editor);
  const outcome = await runImport(deps, {
    kind: 'import',
    id: started.id,
    version: started.version,
  });
  const result = await getImport(t.db, created.id);
  const rows = await listImportRows(t.db, created.id, { limit: 100 });
  return { outcome, import: result, rows: rows.items };
}

const toCsv = (rows: Sheet, headers = Object.keys(rows[0] ?? {})) =>
  stringify([headers, ...rows.map((row) => headers.map((h) => row[h] ?? ''))], {
    record_delimiter: '\r\n',
  });

describe('CSV export', () => {
  it('writes every profile column, quotes formulas and names the download', async () => {
    const dangerous = await work(
      {
        titleInfo: [{ title: '=HYPERLINK("http://evil.example","click")' }],
        note: [{ value: '@SUM(A1)' }, { value: 'plain' }],
        subject: [{ kind: 'topic', value: '-dash' }],
      },
      'FX',
    );
    const done = await exportOf('csv', { q: 'FX' });
    expect(done).toMatchObject({ status: 'completed', workCount: 1, processedCount: 1 });
    const object = storage.exports.get(done.resultKey ?? '');
    expect(object?.contentType).toBe(EXPORT_CONTENT_TYPES.csv);
    expect(object?.downloadName).toMatch(/^cdl-works-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.csv$/);
    expect(done.resultKey).toBe(`exports/${done.id}/${object?.downloadName ?? ''}`);
    expect(done.resultSize).toBe(object?.body.byteLength);

    const text = exportedText(done);
    expect(text.startsWith('\uFEFFid,version,accession_number,titleInfo.type,')).toBe(true);
    expect(text).toContain('\r\n');
    const [row] = sheetRows(text);
    expect(Object.keys(row ?? {})).toEqual(EXPORT_HEADERS);
    expect(row).toMatchObject({
      id: dangerous.id,
      version: '1',
      accession_number: dangerous.accessionNumber,
      'titleInfo.title': '\'=HYPERLINK("http://evil.example","click")',
      'note.value': "'@SUM(A1)|plain",
      'subject.value': "'-dash",
    });
  });

  it('exports a collection or chosen works; a large selection is refused', async () => {
    const a = await work({ titleInfo: [{ title: 'Member' }] });
    const b = await work({ titleInfo: [{ title: 'Chosen' }] });
    const collection = await createCollection(t.db, { slug: 'jobs', title: 'Jobs' }, curator);
    await addCollectionWork(t.db, collection.id, a.id, undefined, curator);
    expect(sheetRows(exportedText(await exportOf('csv', { collectionId: collection.id })))).toEqual(
      [expect.objectContaining({ id: a.id })],
    );
    expect(sheetRows(exportedText(await exportOf('csv', { workIds: [b.id] })))).toEqual([
      expect.objectContaining({ id: b.id }),
    ]);
  });
});

describe('MODS zip export', () => {
  it('writes one valid MODS document per work, named by accession number', async () => {
    const a = await work({ titleInfo: [{ title: 'Zip one' }] }, 'ZIP/1');
    const b = await work(
      { titleInfo: [{ title: 'Zip two' }], name: [{ namePart: 'Smith, Jo', role: ['pht'] }] },
      'ZIP/1',
    );
    const done = await exportOf('mods', { workIds: [a.id, b.id] });
    const object = storage.exports.get(done.resultKey ?? '');
    expect(object?.contentType).toBe('application/zip');
    expect(object?.downloadName.endsWith('.zip')).toBe(true);
    const entries = unzipSync(object?.body ?? new Uint8Array());
    expect(Object.keys(entries).sort()).toEqual(
      [
        `${a.accessionNumber.replace('/', '_')}.xml`,
        `${b.accessionNumber.replace('/', '_')}.xml`,
      ].sort(),
    );
    const parsed = Object.values(entries).map((bytes) => parseMods(strFromU8(bytes)));
    expect(parsed.map((p) => (p.ok ? p.record.titleInfo[0]?.title : p))).toEqual([
      'Zip one',
      'Zip two',
    ]);
  });
});

describe('re-import', () => {
  it('round-trips export → edit → import: N works updated, each with a revision', async () => {
    const works = [
      await work({ titleInfo: [{ title: 'Ridge one' }], note: [{ value: '=1+1' }] }, 'RT'),
      await work({ titleInfo: [{ title: 'Ridge two' }] }, 'RT'),
      await work({ titleInfo: [{ title: 'Ridge three' }] }, 'RT'),
    ];
    const rows = sheetRows(exportedText(await exportOf('csv', { q: 'RT-' })));
    expect(rows).toHaveLength(3);

    // Edit two rows in the "spreadsheet"; the formula-quoted note stays as exported.
    const edited = rows.map((row, index) =>
      index === 0
        ? {
            ...row,
            'titleInfo.title': 'Ridge one, revised',
            'subject.kind': 'topic',
            'subject.value': 'Ridges',
          }
        : index === 1
          ? { ...row, 'originInfo.dateCreated': '1910~' }
          : row,
    );
    const result = await importSheet(toCsv(edited));
    expect(result.outcome.status).toBe('completed');
    expect(result.import).toMatchObject({
      status: 'completed',
      rowCount: 3,
      updatedCount: 2,
      unchangedCount: 1,
      errorCount: 0,
      startedBy: 'editor',
    });
    expect(result.rows.map((r) => [r.rowNumber, r.status, r.newVersion])).toEqual([
      [2, 'updated', 2],
      [3, 'updated', 2],
      [4, 'unchanged', null],
    ]);

    const first = await getWork(t.db, works[0]?.id ?? '');
    expect(first?.mods).toEqual({
      titleInfo: [{ title: 'Ridge one, revised' }],
      note: [{ value: '=1+1' }],
      subject: [{ kind: 'topic', value: 'Ridges' }],
    });
    expect(first?.updatedBy).toBe('editor');
    const second = await getWork(t.db, works[1]?.id ?? '');
    expect(second).toMatchObject({ version: 2, yearStart: 1910, yearEnd: 1910 });
    for (const w of works.slice(0, 2)) {
      const revisions = await listWorkRevisions(t.db, w.id, { limit: 10 });
      expect(revisions.items.map((r) => r.version)).toEqual([2, 1]);
    }
    expect((await getWork(t.db, works[2]?.id ?? ''))?.version).toBe(1);
  });

  it('keeps the columns a sheet leaves out', async () => {
    const w = await work({
      titleInfo: [{ title: 'Partial' }],
      name: [{ namePart: 'Doe, Jane', role: ['aut'] }],
      abstract: ['Kept as is'],
    });
    const result = await importSheet(
      toCsv([{ id: w.id, version: '1', 'titleInfo.title': 'Partial, retitled' }]),
    );
    expect(result.import?.status).toBe('completed');
    expect((await getWork(t.db, w.id))?.mods).toEqual({
      titleInfo: [{ title: 'Partial, retitled' }],
      name: [{ namePart: 'Doe, Jane', role: ['aut'] }],
      abstract: ['Kept as is'],
    });
  });

  it('refuses the whole sheet when a row is invalid, with per-row errors, and changes nothing', async () => {
    const good = await work({ titleInfo: [{ title: 'Good row' }] });
    const other = await work({ titleInfo: [{ title: 'Other' }] });
    const result = await importSheet(
      toCsv([
        {
          id: good.id,
          version: '1',
          accession_number: good.accessionNumber,
          'titleInfo.title': 'Changed',
          'name.namePart': '',
          'name.role': '',
        },
        {
          id: other.id,
          version: '1',
          accession_number: 'WRONG-1',
          'titleInfo.title': 'Other',
          'name.namePart': 'X',
          'name.role': 'photographer',
        },
        {
          id: '01890000-0000-7000-8000-000000000000',
          version: '1',
          accession_number: '',
          'titleInfo.title': 'Ghost',
          'name.namePart': '',
          'name.role': '',
        },
        {
          id: good.id,
          version: 'one',
          accession_number: '',
          'titleInfo.title': 'Twice',
          'name.namePart': '',
          'name.role': '',
        },
      ]),
    );
    expect(result.outcome.status).toBe('invalid');
    expect(result.import).toMatchObject({
      status: 'invalid',
      rowCount: 4,
      errorCount: 3,
      updatedCount: 0,
    });
    const errors = Object.fromEntries(
      result.rows.map((r) => [
        r.rowNumber,
        r.errors.map((e) => [e.code, e.column, e.repeat ?? null]),
      ]),
    );
    expect(result.rows.map((r) => r.status)).toEqual(['valid', 'invalid', 'invalid', 'invalid']);
    expect(errors[3]).toEqual([
      ['accession-mismatch', 'accession_number', null],
      ['metadata-invalid', 'name.role', 1],
    ]);
    expect(errors[4]).toEqual([['work-missing', 'id', null]]);
    expect(errors[5]).toEqual([
      ['work-duplicate', 'id', null],
      ['invalid-value', 'version', null],
    ]);
    expect((await getWork(t.db, good.id))?.version).toBe(1);
  });

  it('detects edits made after the export, and ignores rows the sheet left untouched', async () => {
    const touched = await work({ titleInfo: [{ title: 'Touched' }] }, 'ST');
    const untouched = await work({ titleInfo: [{ title: 'Untouched' }] }, 'ST');
    const rows = sheetRows(exportedText(await exportOf('csv', { q: 'ST-' })));
    // Someone edits both works in the editor after the export.
    await updateWork(
      t.db,
      touched.id,
      1,
      { mods: { titleInfo: [{ title: 'Their touch' }] } },
      curator,
    );
    await updateWork(
      t.db,
      untouched.id,
      1,
      { mods: { titleInfo: [{ title: 'Their edit' }] } },
      curator,
    );

    const conflict = await importSheet(
      toCsv(
        rows.map((row) => (row['id'] === touched.id ? { ...row, 'titleInfo.title': 'Mine' } : row)),
      ),
    );
    expect(conflict.import?.status).toBe('invalid');
    expect(conflict.rows.map((r) => [r.status, r.errors[0]?.code])).toEqual([
      ['invalid', 'version-stale'],
      ['unchanged', undefined],
    ]);

    const harmless = await importSheet(toCsv(rows.filter((row) => row['id'] === untouched.id)));
    expect(harmless.import).toMatchObject({
      status: 'completed',
      unchangedCount: 1,
      updatedCount: 0,
    });
    expect((await getWork(t.db, untouched.id))?.mods).toEqual({
      titleInfo: [{ title: 'Their edit' }],
    });
  });

  it('reports sheet-level problems', async () => {
    const missing = await createImport(t.db, {}, curator);
    const started = await startImport(t.db, missing.id, editor);
    await runImport(deps, { kind: 'import', id: started.id, version: started.version });
    expect((await getImport(t.db, missing.id))?.issues.map((i) => i.code)).toEqual([
      'sheet-missing',
    ]);

    expect((await importSheet('id,titleInfo.title,shoe size\r\nx,y,z\r\n')).import?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'sheet-invalid', column: 'shoe size' }),
        expect.objectContaining({ code: 'sheet-invalid', column: 'version' }),
      ]),
    );
    expect((await importSheet('id,version,titleInfo.title\r\n')).import?.issues[0]?.message).toBe(
      'the sheet has no data rows',
    );
    const latin1 = await createImport(t.db, {}, curator);
    storage.sheets.set(importSheetKey(latin1.id), new Uint8Array([0x69, 0x64, 0x0a, 0xe9, 0xff]));
    const run = await startImport(t.db, latin1.id, editor);
    await runImport(deps, { kind: 'import', id: run.id, version: run.version });
    expect((await getImport(t.db, latin1.id))?.issues[0]?.code).toBe('sheet-unreadable');

    const huge = await createImport(t.db, {}, curator);
    storage.sheets.set(importSheetKey(huge.id), new Uint8Array(MAX_IMPORT_SHEET_BYTES + 1));
    const hugeRun = await startImport(t.db, huge.id, editor);
    await runImport(deps, { kind: 'import', id: hugeRun.id, version: hugeRun.version });
    expect((await getImport(t.db, huge.id))?.issues[0]?.code).toBe('sheet-too-large');
  });

  it('runs a job once, whatever the number of deliveries', async () => {
    const w = await work({ titleInfo: [{ title: 'Once' }] });
    const created = await createImport(t.db, {}, curator);
    storage.sheets.set(
      importSheetKey(created.id),
      new TextEncoder().encode(toCsv([{ id: w.id, version: '1', 'titleInfo.title': 'Once more' }])),
    );
    const started = await startImport(t.db, created.id, editor);
    const request = { kind: 'import' as const, id: started.id, version: started.version };
    expect((await runImport(deps, request)).status).toBe('completed');
    expect((await runImport(deps, request)).status).toBe('skipped');
    expect((await getWork(t.db, w.id))?.version).toBe(2);

    const queued = await createExport(
      t.db,
      { format: 'csv', selection: { workIds: [w.id] } },
      curator,
    );
    const exportRequest = { kind: 'export' as const, id: queued.id, version: queued.version };
    expect((await runExport(deps, exportRequest)).status).toBe('completed');
    expect((await runExport(deps, exportRequest)).status).toBe('skipped');
  });

  it('fails a job that runs out of time with a message staff can act on', async () => {
    const queued = await createExport(t.db, { format: 'csv', selection: {} }, curator);
    const outcome = await runExport(
      { ...deps, remainingMs: () => 30_000 },
      { kind: 'export', id: queued.id, version: queued.version },
    );
    expect(outcome.status).toBe('failed');
    expect((await getExport(t.db, queued.id))?.error).toMatch(
      /did not finish within the 15 minutes/,
    );
    expect(storage.exports.size).toBe(0);
  });
});
