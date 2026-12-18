import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBatch, getBatch, listBatchRows, startValidation, WORK_TYPES } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { PROFILE_COLUMNS, readTable } from '@cdl/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { batchFileKey, batchSheetKey } from '../src/layout.js';
import { INGEST_COLUMNS } from '../src/sheet.js';
import { memoryBatchStorage } from '../src/storage.js';
import { validateBatch } from '../src/validate.js';
import { threePagePdf } from './pdf-fixtures.js';
import { fixture } from './support.js';

/**
 * The sample sheets the staff UI offers for download (`packages/admin-ui/public/templates`):
 * each one must pass the real validator with files of its names uploaded, so a change to the
 * columns or the rules that would break a sample fails here first.
 */
const TEMPLATES = join(import.meta.dirname, '../../admin-ui/public/templates');
const sheets = readdirSync(TEMPLATES).filter((name) => name.endsWith('.csv'));
const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

/** Content of the right kind for a file the sheet names, chosen by its extension. */
async function contentFor(path: string): Promise<Uint8Array> {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  switch (extension) {
    case 'tif':
      return fixture('tiny.tif');
    case 'jpg':
      return fixture('tiny.jpg');
    case 'mp4':
      return fixture('tiny.mp4');
    case 'mp3':
      return fixture('tiny.mp3');
    case 'vtt':
      return fixture('tiny.vtt');
    case 'pdf':
      return threePagePdf();
    case 'zip':
      return new TextEncoder().encode('PK\u0003\u0004 zipped page masters');
    default:
      throw new Error(`no fixture for ${path}`);
  }
}

function read(name: string) {
  const table = readTable(readFileSync(join(TEMPLATES, name), 'utf8'), {
    extraColumns: Object.values(INGEST_COLUMNS),
  });
  if (!table.ok) throw new Error(`${name}: ${JSON.stringify(table.issues)}`);
  return table;
}

describe('sample ingest sheets', () => {
  it('offers the three by type and the all-columns sheet', () => {
    expect(sheets.sort()).toEqual([
      'ingest-sheet-all-columns.csv',
      'ingest-sheet-documents.csv',
      'ingest-sheet-images.csv',
      'ingest-sheet-video-audio.csv',
    ]);
  });

  it('lists every column the validator accepts in the all-columns sheet, and no rows', () => {
    const table = read('ingest-sheet-all-columns.csv');
    expect(table.rows).toEqual([]);
    expect([...table.headers].sort()).toEqual(
      [...Object.values(INGEST_COLUMNS), ...PROFILE_COLUMNS.map((c) => c.header)].sort(),
    );
  });

  it.each(sheets.filter((name) => name !== 'ingest-sheet-all-columns.csv'))(
    '%s is valid with its files uploaded',
    async (name) => {
      const bytes = new Uint8Array(readFileSync(join(TEMPLATES, name)));
      const paths = new Set(
        read(name).rows.flatMap((row) =>
          [row.extras[INGEST_COLUMNS.filename], row.extras[INGEST_COLUMNS.captions]].filter(
            (path): path is string => path !== undefined && path !== '',
          ),
        ),
      );
      const { batch: created } = await createBatch(t.db, {}, actor);
      const objects = new Map<string, Uint8Array>([[batchSheetKey(created.id), bytes]]);
      for (const path of paths) objects.set(batchFileKey(created.id, path), await contentFor(path));
      const batch = await startValidation(t.db, created.id, actor);

      const result = await validateBatch(
        {
          db: t.db,
          storage: memoryBatchStorage(objects),
          ingestibleWorkTypes: WORK_TYPES,
        },
        { batchId: batch.id, version: batch.version },
      );

      const rows = (await listBatchRows(t.db, batch.id, { limit: 100 })).items;
      expect(rows.flatMap((row) => row.errors)).toEqual([]);
      expect(rows.flatMap((row) => row.data.warnings ?? [])).toEqual([]);
      expect(result).toEqual({ status: 'applied', valid: true });
      expect(await getBatch(t.db, batch.id)).toMatchObject({ status: 'valid', issues: [] });
    },
  );

  it('covers every work type between them', () => {
    const types = sheets.flatMap((name) =>
      read(name)
        .rows.map((row) => row.extras[INGEST_COLUMNS.workType] ?? '')
        .filter((type) => type !== ''),
    );
    expect(new Set(types)).toEqual(new Set(WORK_TYPES));
  });
});
