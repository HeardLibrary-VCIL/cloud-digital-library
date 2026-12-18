import {
  createBatch,
  createWork,
  fileSets,
  getBatch,
  listBatchRows,
  reopenBatchForUploads,
  startValidation,
  works,
  type IngestBatch,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { batchFileKey, batchSheetKey, MAX_SHEET_BYTES } from '../src/layout.js';
import { memoryBatchStorage, type BatchStorage } from '../src/storage.js';
import { validateBatch } from '../src/validate.js';
import { csv, fileRow, fixture } from './support.js';

const actor = { username: 'curator' };
const encode = (text: string) => new TextEncoder().encode(text);

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
  await createWork(
    t.db,
    { accessionNumber: 'EXISTING', mods: { titleInfo: [{ title: 'Already here' }] } },
    actor,
  );
});
afterAll(async () => {
  await t.close();
});

async function counts() {
  const [w] = await t.db.select({ n: count() }).from(works);
  const [f] = await t.db.select({ n: count() }).from(fileSets);
  return { works: w?.n, fileSets: f?.n };
}

/** A new batch in `validating`, with `files` (path -> content) and an optional sheet uploaded. */
async function batchWith(
  sheet: string | Uint8Array | undefined,
  files: Record<string, Uint8Array>,
): Promise<{
  batch: IngestBatch;
  run: { batchId: string; version: number };
  storage: BatchStorage;
  objects: Map<string, Uint8Array>;
}> {
  const { batch: created } = await createBatch(t.db, {}, actor);
  const objects = new Map<string, Uint8Array>();
  if (sheet !== undefined) {
    objects.set(batchSheetKey(created.id), typeof sheet === 'string' ? encode(sheet) : sheet);
  }
  for (const [path, body] of Object.entries(files)) {
    objects.set(batchFileKey(created.id, path), body);
  }
  const batch = await startValidation(t.db, created.id, actor);
  return {
    batch,
    run: { batchId: batch.id, version: batch.version },
    storage: memoryBatchStorage(objects),
    objects,
  };
}

async function rowsOf(batchId: string) {
  return (await listBatchRows(t.db, batchId, { limit: 100 })).items;
}

describe('validateBatch', () => {
  it('records per-row errors for a bad sheet and creates no works', async () => {
    const before = await counts();
    const { batch, run, storage } = await batchWith(
      csv([
        fileRow('EXISTING', 'E-1'),
        fileRow('W1', 'W1-1', { filename: 'missing.tif' }),
        fileRow('W2', 'W2-1', { filename: 'notes.txt' }),
        fileRow('W3', 'W1-1', { filename: 'W3.tif', 'titleInfo.title': '' }),
      ]),
      {
        'E-1.tif': fixture('tiny.tif'),
        'notes.txt': encode('not an image'),
        'W3.tif': fixture('tiny.tif'),
      },
    );
    expect(await validateBatch({ db: t.db, storage }, run)).toEqual({
      status: 'applied',
      valid: false,
    });
    expect(await getBatch(t.db, batch.id)).toMatchObject({
      status: 'invalid',
      rowCount: 4,
      okCount: 0,
      errorCount: 4,
      issues: [],
    });
    const rows = await rowsOf(batch.id);
    expect(rows.map((row) => [row.rowNumber, row.status, row.errors.map((e) => e.code)])).toEqual([
      [2, 'invalid', ['work-exists']],
      [3, 'invalid', ['file-missing']],
      [4, 'invalid', ['mime-not-allowed']],
      [5, 'invalid', ['metadata-invalid', 'file-accession-duplicate']],
    ]);
    expect(rows[2]?.errors[0]).toMatchObject({
      row: 4,
      column: 'filename',
      message: expect.stringContaining('text/plain by extension') as string,
    });
    expect(await counts()).toEqual(before);
  });

  it('marks a good sheet valid and records each file as found', async () => {
    const before = await counts();
    const { batch, run, storage, objects } = await batchWith(
      csv([
        fileRow('G1', 'G1-1', { filename: 'box 1/g1-front.tif' }),
        {
          work_accession_number: 'G1',
          file_accession_number: 'G1-2',
          filename: 'box 1/g1-back.jpg',
          role: 'A',
        },
        fileRow('G2', 'G2-1', { filename: 'g2.png' }),
      ]),
      {
        'box 1/g1-front.tif': fixture('tiny.tif'),
        'box 1/g1-back.jpg': fixture('tiny.jpg'),
        'g2.png': fixture('tiny.png'),
        'unused.tif': fixture('tiny.tif'),
      },
    );
    expect(await validateBatch({ db: t.db, storage }, run)).toEqual({
      status: 'applied',
      valid: true,
    });
    expect(await getBatch(t.db, batch.id)).toMatchObject({
      status: 'valid',
      rowCount: 3,
      okCount: 3,
      errorCount: 0,
      sheetKey: batchSheetKey(batch.id),
    });
    const rows = await rowsOf(batch.id);
    expect(rows.map((row) => row.data.file?.mime)).toEqual([
      'image/tiff',
      'image/jpeg',
      'image/png',
    ]);
    const front = batchFileKey(batch.id, 'box 1/g1-front.tif');
    expect(rows[0]?.data.file).toEqual({
      key: front,
      size: objects.get(front)?.byteLength,
      etag: (await storage.stat(front))?.etag,
      mime: 'image/tiff',
    });
    expect(await counts()).toEqual(before);
  });

  it.each([
    ['no sheet', undefined, 'sheet-missing'],
    ['a sheet that is not UTF-8', new Uint8Array([0x66, 0xe9, 0x0a]), 'sheet-unreadable'],
    ['a sheet with a bad header', 'filename,colour\r\nx.tif,red\r\n', 'sheet-invalid'],
  ] as const)('records %s as a batch issue', async (_name, sheet, code) => {
    const { batch, run, storage } = await batchWith(sheet, {});
    await validateBatch({ db: t.db, storage }, run);
    const after = await getBatch(t.db, batch.id);
    expect(after).toMatchObject({ status: 'invalid', rowCount: 0 });
    expect(after?.issues.map((issue) => (issue as { code: string }).code)).toContain(code);
  });

  it('names the first line that is not UTF-8 and how to save the sheet from Excel', async () => {
    // "Café" as Excel's plain "CSV" writes it on a Mac or Windows (0xE9 for é), on line 3.
    const sheet = new Uint8Array([
      ...new TextEncoder().encode('filename,titleInfo.title\r\nx.tif,Cafe\r\ny.tif,Caf'),
      0xe9,
      0x0d,
      0x0a,
    ]);
    const { batch, run, storage } = await batchWith(sheet, {});
    await validateBatch({ db: t.db, storage }, run);
    expect((await getBatch(t.db, batch.id))?.issues).toEqual([
      {
        code: 'sheet-unreadable',
        message:
          'the sheet is not UTF-8 text (line 3 is the first that is not); in Excel, save it with Save As › "CSV UTF-8 (Comma delimited) (.csv)", not plain "CSV"',
      },
    ]);
  });

  it('refuses an oversized sheet without reading it', async () => {
    const { batch, run, storage } = await batchWith('x', {});
    const big: BatchStorage = {
      ...storage,
      stat: (key) => Promise.resolve({ key, size: MAX_SHEET_BYTES + 1, etag: '"x"' }),
      read: () => Promise.reject(new Error('must not read')),
    };
    await validateBatch({ db: t.db, storage: big }, run);
    expect((await getBatch(t.db, batch.id))?.issues).toEqual([
      expect.objectContaining({ code: 'sheet-too-large' }),
    ]);
  });

  it('records a validator-error when S3 fails, so the batch does not stay validating', async () => {
    const { batch, run, storage } = await batchWith(csv([fileRow('F1', 'F1-1')]), {});
    const failing: BatchStorage = { ...storage, list: () => Promise.reject(new Error('S3 down')) };
    await validateBatch({ db: t.db, storage: failing }, run);
    expect(await getBatch(t.db, batch.id)).toMatchObject({
      status: 'invalid',
      issues: [expect.objectContaining({ code: 'validator-error' })],
    });
  });

  it('skips a run that is not current, and discards one superseded while it ran', async () => {
    const { batch, run, storage } = await batchWith(csv([fileRow('S1', 'S1-1')]), {
      'S1-1.tif': fixture('tiny.tif'),
    });
    expect(await validateBatch({ db: t.db, storage }, { ...run, version: 1 })).toEqual({
      status: 'skipped',
    });

    const racing: BatchStorage = {
      ...storage,
      list: async (prefix) => {
        await reopenBatchForUploads(t.db, batch.id, actor);
        return storage.list(prefix);
      },
    };
    expect(await validateBatch({ db: t.db, storage: racing }, run)).toEqual({
      status: 'skipped',
    });
    expect(await getBatch(t.db, batch.id)).toMatchObject({ status: 'created', rowCount: 0 });
    expect(await rowsOf(batch.id)).toEqual([]);
  });
});
