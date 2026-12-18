import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveBatch,
  completeValidation,
  ConflictError,
  createBatch,
  createWork,
  findAccessionConflicts,
  getBatch,
  ingestBatches,
  ingestRows,
  InvalidStateError,
  listBatches,
  listBatchRows,
  NotFoundError,
  PreconditionFailedError,
  reopenBatchForUploads,
  startValidation,
  VALIDATION_STALE_AFTER_SECONDS,
  works,
  type ValidatedRow,
  type ValidationOutcome,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'curator' };
const MISSING = '01890000-0000-7000-8000-000000000000';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

function row(n: number, status: 'valid' | 'invalid', work = `W-${n}`): ValidatedRow {
  return {
    row: n,
    status,
    data: { cells: { work_accession_number: work }, workAccessionNumber: work },
    errors: status === 'invalid' ? [{ code: 'file-missing', message: 'x', row: n }] : [],
  };
}

const outcome = (rows: ValidatedRow[], issues: ValidationOutcome['issues'] = []) => ({
  issues,
  rows,
  sheetKey: 'batches/x/sheet.csv',
});

let unique = 0;
/** A valid batch; by default one row with accession numbers no other batch uses. */
async function validBatch(rows = [row(2, 'valid', `W-unique-${(unique += 1)}`)]) {
  const { batch } = await createBatch(t.db, { label: 'valid' }, actor);
  const run = await startValidation(t.db, batch.id, actor);
  expect(await completeValidation(t.db, batch.id, run.version, outcome(rows))).toBeDefined();
  const current = await getBatch(t.db, batch.id);
  if (!current) throw new Error('missing batch');
  return current;
}

describe('createBatch', () => {
  it('creates version 1 in status created', async () => {
    const { batch, created } = await createBatch(t.db, { label: 'Box 1' }, actor);
    expect(created).toBe(true);
    expect(batch).toMatchObject({
      status: 'created',
      label: 'Box 1',
      version: 1,
      rowCount: 0,
      issues: [],
      createdBy: 'curator',
    });
  });

  it('returns the first batch for a retried Idempotency-Key, and refuses other reuse', async () => {
    const first = await createBatch(t.db, { label: 'L', idempotencyKey: 'key-1' }, actor);
    const again = await createBatch(t.db, { label: 'L', idempotencyKey: 'key-1' }, actor);
    expect(again).toEqual({ batch: first.batch, created: false });
    await expect(
      createBatch(t.db, { label: 'other', idempotencyKey: 'key-1' }, actor),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      createBatch(t.db, { label: 'L', idempotencyKey: 'key-1' }, { username: 'someone' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('lists batches newest first with keyset pages', async () => {
    await createBatch(t.db, { label: 'third' }, actor);
    const page1 = await listBatches(t.db, { limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = await listBatches(t.db, { before: page1.items.at(-1)?.id, limit: 100 });
    const ids = [...page1.items, ...page2.items].map((b) => b.id);
    expect(ids).toEqual([...ids].sort().reverse());
  });
});

describe('validation runs', () => {
  it('moves created -> validating -> invalid and stores rows, counts and issues', async () => {
    const { batch } = await createBatch(t.db, {}, actor);
    const run = await startValidation(t.db, batch.id, actor);
    expect(run).toMatchObject({ status: 'validating', version: 2 });
    const applied = await completeValidation(
      t.db,
      batch.id,
      run.version,
      outcome([row(2, 'valid'), row(3, 'invalid')]),
    );
    expect(applied).toEqual(await getBatch(t.db, batch.id));
    expect(applied).toMatchObject({
      status: 'invalid',
      version: 3,
      rowCount: 2,
      okCount: 1,
      errorCount: 1,
      sheetKey: 'batches/x/sheet.csv',
      validatedAt: expect.any(Date) as Date,
    });
    const invalid = await listBatchRows(t.db, batch.id, { status: 'invalid', limit: 10 });
    expect(invalid.items.map((r) => [r.rowNumber, r.errors])).toEqual([
      [3, [{ code: 'file-missing', message: 'x', row: 3 }]],
    ]);
  });

  it('is valid only with rows, all valid, and no batch issues', async () => {
    for (const [rows, issues, status] of [
      [[row(2, 'valid')], [], 'valid'],
      [[], [], 'invalid'],
      [[row(2, 'valid')], [{ code: 'sheet-invalid', message: 'bad header' }], 'invalid'],
    ] as const) {
      const { batch } = await createBatch(t.db, {}, actor);
      const run = await startValidation(t.db, batch.id, actor);
      await completeValidation(t.db, batch.id, run.version, outcome([...rows], [...issues]));
      expect((await getBatch(t.db, batch.id))?.status).toBe(status);
    }
  });

  it('replaces the rows of an earlier run', async () => {
    const batch = await validBatch([row(2, 'valid'), row(3, 'valid'), row(4, 'valid')]);
    const run = await startValidation(t.db, batch.id, actor);
    await completeValidation(t.db, batch.id, run.version, outcome([row(2, 'invalid')]));
    const rows = await listBatchRows(t.db, batch.id, { limit: 10 });
    expect(rows.items.map((r) => r.rowNumber)).toEqual([2]);
  });

  it('discards the results of a superseded run', async () => {
    const { batch } = await createBatch(t.db, {}, actor);
    const run = await startValidation(t.db, batch.id, actor);
    await reopenBatchForUploads(t.db, batch.id, actor);
    expect(
      await completeValidation(t.db, batch.id, run.version, outcome([row(2, 'valid')])),
    ).toBeUndefined();
    expect(await getBatch(t.db, batch.id)).toMatchObject({ status: 'created', rowCount: 0 });
    expect(await t.db.select().from(ingestRows).where(eq(ingestRows.batchId, batch.id))).toEqual(
      [],
    );
  });

  it('refuses a second run while one is in progress, unless it is stale', async () => {
    const { batch } = await createBatch(t.db, {}, actor);
    await startValidation(t.db, batch.id, actor);
    await expect(startValidation(t.db, batch.id, actor)).rejects.toBeInstanceOf(InvalidStateError);
    await t.db
      .update(ingestBatches)
      .set({
        updatedAt: sql`now() - make_interval(secs => ${VALIDATION_STALE_AFTER_SECONDS + 1})`,
      })
      .where(eq(ingestBatches.id, batch.id));
    expect(await startValidation(t.db, batch.id, actor)).toMatchObject({
      status: 'validating',
      version: 3,
    });
  });

  it('inserts large sheets in chunks', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => row(i + 2, 'valid'));
    const batch = await validBatch(rows);
    expect(batch).toMatchObject({ status: 'valid', rowCount: 250, okCount: 250 });
    const page = await listBatchRows(t.db, batch.id, { after: 200, limit: 100 });
    expect(page.items.map((r) => r.rowNumber)).toEqual(
      Array.from({ length: 51 }, (_, i) => i + 201),
    );
    expect(page.hasMore).toBe(false);
  });

  it('answers NotFound for unknown batches', async () => {
    await expect(startValidation(t.db, MISSING, actor)).rejects.toBeInstanceOf(NotFoundError);
    await expect(listBatchRows(t.db, MISSING, { limit: 1 })).rejects.toBeInstanceOf(NotFoundError);
    await expect(reopenBatchForUploads(t.db, MISSING, actor)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('uploads', () => {
  it('returns a valid batch to created, and leaves created and invalid ones alone', async () => {
    const batch = await validBatch();
    expect(await reopenBatchForUploads(t.db, batch.id, actor)).toMatchObject({
      status: 'created',
      version: batch.version + 1,
    });
    const again = await reopenBatchForUploads(t.db, batch.id, actor);
    expect(again.version).toBe(batch.version + 1);
  });

  it('is refused once the batch is approved', async () => {
    const batch = await validBatch();
    await approveBatch(t.db, batch.id, batch.version, actor);
    await expect(reopenBatchForUploads(t.db, batch.id, actor)).rejects.toBeInstanceOf(
      InvalidStateError,
    );
  });
});

describe('approveBatch', () => {
  it('approves a valid batch at its version, recording who and when', async () => {
    const batch = await validBatch();
    const { batch: approved, changed } = await approveBatch(t.db, batch.id, batch.version, {
      username: 'boss',
    });
    expect(changed).toBe(true);
    expect(approved).toMatchObject({
      status: 'approved',
      version: batch.version + 1,
      approvedBy: 'boss',
      approvedAt: expect.any(Date) as Date,
    });
    const again = await approveBatch(t.db, batch.id, approved.version, actor);
    expect(again).toEqual({ batch: approved, changed: false });
  });

  it('is 412 at a stale version and refused before the batch is valid', async () => {
    const batch = await validBatch();
    await expect(approveBatch(t.db, batch.id, batch.version - 1, actor)).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    const { batch: fresh } = await createBatch(t.db, {}, actor);
    await expect(approveBatch(t.db, fresh.id, 1, actor)).rejects.toBeInstanceOf(InvalidStateError);
    await expect(approveBatch(t.db, MISSING, 1, actor)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('approving batches that compete for accession numbers', () => {
  const rowFor = (work: string, file: string): ValidatedRow => ({
    row: 2,
    status: 'valid',
    data: { cells: {}, workAccessionNumber: work, fileAccessionNumber: file },
    errors: [],
  });

  it('approves only the first of two valid batches with the same numbers', async () => {
    const first = await validBatch([rowFor('RACE-W', 'RACE-F1')]);
    const second = await validBatch([rowFor('RACE-W2', 'RACE-F1')]);
    await approveBatch(t.db, first.id, first.version, actor);
    const refused = approveBatch(t.db, second.id, second.version, actor);
    await expect(refused).rejects.toBeInstanceOf(ConflictError);
    await expect(refused).rejects.toThrow('RACE-F1');
    expect(await getBatch(t.db, second.id)).toMatchObject({
      status: 'valid',
      version: second.version,
    });
  });

  it('refuses a batch whose work was created after it was validated', async () => {
    const batch = await validBatch([rowFor('LATE-W', 'LATE-F1')]);
    await createWork(
      t.db,
      { accessionNumber: 'LATE-W', mods: { titleInfo: [{ title: 'Created meanwhile' }] } },
      actor,
    );
    await expect(approveBatch(t.db, batch.id, batch.version, actor)).rejects.toThrow('LATE-W');
  });
});

describe('approving large batches (internal load-test report, Phase 2)', () => {
  const ROWS = 5000;
  const sheet = (prefix: string, collideAt?: string): ValidatedRow[] =>
    Array.from({ length: ROWS }, (_, i) => ({
      row: i + 2,
      status: 'valid' as const,
      data: {
        cells: {},
        workAccessionNumber: `${prefix}-W-${String(i)}`,
        fileAccessionNumber:
          collideAt !== undefined && i === ROWS - 1 ? collideAt : `${prefix}-F-${String(i)}`,
      },
      errors: [],
    }));

  it('checks accession numbers set-based, whatever the batch size and the valid rows before it', async () => {
    // An approved 5,000-row batch reserves its numbers; a stale valid one only adds rows.
    const reserving = await validBatch(sheet('BIG-A'));
    await approveBatch(t.db, reserving.id, reserving.version, actor);
    await validBatch(sheet('BIG-STALE'));
    // A clash on the last row of 5,000 is still found.
    const clashing = await validBatch(sheet('BIG-C', 'BIG-A-F-17'));
    await expect(approveBatch(t.db, clashing.id, clashing.version, actor)).rejects.toThrow(
      'BIG-A-F-17',
    );
    // The per-row check took about 8 s here (100-290 s on demo); set-based it takes about
    // 10 ms.
    const clean = await validBatch(sheet('BIG-D'));
    const started = performance.now();
    const { changed } = await approveBatch(t.db, clean.id, clean.version, actor);
    expect(changed).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 120_000);
});

describe('findAccessionConflicts', () => {
  it('finds existing works and file sets and numbers reserved by approved batches', async () => {
    const work = await createWork(
      t.db,
      { accessionNumber: 'AC-EXISTS', mods: { titleInfo: [{ title: 'x' }] } },
      actor,
    );
    await t.db.execute(
      sql`insert into file_sets (work_id, role, rank, accession_number) values (${work.id}::uuid, 'A', 0, 'AC-FILE-EXISTS')`,
    );
    const reserving = await validBatch([
      {
        row: 2,
        status: 'valid',
        data: { cells: {}, workAccessionNumber: 'AC-RES', fileAccessionNumber: 'AC-RES-1' },
        errors: [],
      },
    ]);
    const { batch: mine } = await createBatch(t.db, {}, actor);
    const query = {
      works: ['AC-EXISTS', 'AC-RES', 'AC-FREE'],
      fileSets: ['AC-FILE-EXISTS', 'AC-RES-1', 'AC-FREE-1'],
    };

    // A batch that is merely valid reserves nothing yet.
    expect((await findAccessionConflicts(t.db, mine.id, query)).reservedWorks).toEqual(new Set());

    await approveBatch(t.db, reserving.id, reserving.version, actor);
    expect(await findAccessionConflicts(t.db, mine.id, query)).toEqual({
      existingWorks: new Set(['AC-EXISTS']),
      existingFileSets: new Set(['AC-FILE-EXISTS']),
      reservedWorks: new Set(['AC-RES']),
      reservedFileSets: new Set(['AC-RES-1']),
    });
    // A batch never conflicts with itself.
    const own = await findAccessionConflicts(t.db, reserving.id, query);
    expect(own.reservedWorks).toEqual(new Set());
    expect(await t.db.select().from(works).where(eq(works.accessionNumber, 'AC-RES'))).toEqual([]);
  });

  it('handles empty lists', async () => {
    const { batch } = await createBatch(t.db, {}, actor);
    expect(await findAccessionConflicts(t.db, batch.id, { works: [], fileSets: [] })).toEqual({
      existingWorks: new Set(),
      existingFileSets: new Set(),
      reservedWorks: new Set(),
      reservedFileSets: new Set(),
    });
  });
});
