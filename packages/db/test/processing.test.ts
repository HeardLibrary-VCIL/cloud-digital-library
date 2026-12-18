import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveBatch,
  beginStep,
  collectionWorks,
  ConflictError,
  createCollection,
  deleteCollection,
  getCollection,
  getWork,
  InvalidReferenceError,
  completeStep,
  completeValidation,
  createBatch,
  createWork,
  failStep,
  fileSets,
  finalizeFileSet,
  finishProcessing,
  getBatch,
  ingestBatches,
  ingestRows,
  InvalidStateError,
  listFileSetSteps,
  listProcessingItems,
  markFileSetFailed,
  outbox,
  resolveBatchProcessing,
  startProcessing,
  startValidation,
  workDocuments,
  workRevisions,
  works,
  type CompletionOptions,
  type IngestRowData,
  type ProcessingItem,
  type ValidatedRow,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'curator' };
const MISSING_ID = '01890000-0000-7000-8000-000000000000';
const EXECUTION = 'arn:aws:states:us-east-1:123456789012:execution:cdl-dev-x-ingest-batch:run-1';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let unique = 0;

interface FileSpec {
  readonly row: number;
  readonly work: string;
  readonly file: string;
  readonly role?: 'A' | 'P';
  /** The describing row of the work (default: this row). */
  readonly workRow?: number;
  readonly title?: string;
}

function validRow(spec: FileSpec): ValidatedRow {
  const describes = spec.workRow === undefined || spec.workRow === spec.row;
  const data: IngestRowData = {
    cells: { work_accession_number: spec.work },
    workAccessionNumber: spec.work,
    fileAccessionNumber: spec.file,
    filename: `${spec.file}.tif`,
    role: spec.role ?? 'A',
    label: `Label ${spec.file}`,
    workRow: spec.workRow ?? spec.row,
    ...(describes
      ? {
          work: {
            workType: 'image' as const,
            visibility: 'private' as const,
            behavior: null,
            mods: { titleInfo: [{ title: spec.title ?? `Title of ${spec.work}` }] },
          },
        }
      : {}),
    file: {
      key: `batches/b/files/${spec.file}.tif`,
      size: 1234,
      etag: `"etag-${spec.file}"`,
      mime: 'image/tiff',
    },
  };
  return { row: spec.row, status: 'valid', data, errors: [] };
}

/** A batch with these rows, validated and approved (with these completion options). */
async function approve(rows: readonly FileSpec[], options: CompletionOptions = {}) {
  const { batch } = await createBatch(t.db, { label: 'processing' }, actor);
  const run = await startValidation(t.db, batch.id, actor);
  const validated = await completeValidation(t.db, batch.id, run.version, {
    issues: [],
    rows: rows.map(validRow),
    sheetKey: `batches/${batch.id}/sheet.csv`,
  });
  if (validated?.status !== 'valid') throw new Error('batch did not validate');
  const { batch: approved } = await approveBatch(t.db, batch.id, validated.version, actor, options);
  return approved;
}

/** Three works: W1 with an access and a preservation file plus a second access file, W2, W3. */
function sheet(): [FileSpec, FileSpec, FileSpec, FileSpec, FileSpec] {
  const s = `-${(unique += 1)}`;
  return [
    { row: 2, work: `W1${s}`, file: `F1a${s}` },
    { row: 3, work: `W2${s}`, file: `F2a${s}` },
    { row: 4, work: `W1${s}`, file: `F1p${s}`, role: 'P', workRow: 2 },
    { row: 5, work: `W1${s}`, file: `F1b${s}`, workRow: 2 },
    { row: 6, work: `W3${s}`, file: `F3a${s}` },
  ];
}

async function rowsOf(batchId: string) {
  return t.db
    .select()
    .from(ingestRows)
    .where(eq(ingestRows.batchId, batchId))
    .orderBy(ingestRows.rowNumber);
}

async function allItems(batchId: string): Promise<ProcessingItem[]> {
  const items: ProcessingItem[] = [];
  for (;;) {
    const page = await listProcessingItems(t.db, batchId, {
      after: items.at(-1)?.row ?? 0,
      limit: 2,
    });
    items.push(...page);
    if (page.length < 2) return items;
  }
}

const facts = (item: ProcessingItem) => ({
  mime: 'image/tiff',
  mediaKind: 'image' as const,
  size: 1234,
  sha256: 'a'.repeat(64),
  md5: 'b'.repeat(32),
  masterKey: `masters/${item.fileSetId}.tif`,
  exif: { Make: 'Scanner' },
  pyramid:
    item.role === 'A' ? { key: `pyramids/${item.fileSetId}.tif`, width: 16, height: 12 } : null,
});

describe('startProcessing', () => {
  it('moves an approved batch to running and creates its works and file sets once', async () => {
    const specs = sheet();
    const batch = await approve(specs);
    const started = await startProcessing(t.db, batch.id, EXECUTION);
    expect(started).toMatchObject({ createdWorks: 3, createdFileSets: 5, failedRows: 0 });
    expect(started.batch).toMatchObject({
      status: 'running',
      sfnArn: EXECUTION,
      version: batch.version + 1,
    });

    const rows = await rowsOf(batch.id);
    expect(rows.map((r) => r.status)).toEqual(Array(5).fill('processing'));
    const [w1] = await t.db.select().from(works).where(eq(works.accessionNumber, specs[0].work));
    if (!w1) throw new Error('W1 was not created');
    expect(w1).toMatchObject({
      version: 1,
      createdBy: 'curator',
      mods: { titleInfo: [{ title: `Title of ${specs[0].work}` }] },
    });
    const sets = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.workId, w1.id))
      .orderBy(fileSets.role, fileSets.rank);
    expect(sets.map((f) => [f.accessionNumber, f.role, f.rank, f.status, f.label])).toEqual([
      [specs[0].file, 'A', 1, 'processing', `Label ${specs[0].file}`],
      [specs[3].file, 'A', 2, 'processing', `Label ${specs[3].file}`],
      [specs[2].file, 'P', 1, 'processing', `Label ${specs[2].file}`],
    ]);
    expect(w1.representativeFileSetId).toBe(sets[0]?.id);
    expect(rows.find((r) => r.rowNumber === 4)).toMatchObject({
      workId: w1.id,
      fileSetId: sets[2]?.id,
    });

    const [revision] = await t.db
      .select()
      .from(workRevisions)
      .where(eq(workRevisions.workId, w1.id));
    expect(revision?.snapshot).toMatchObject({ representativeFileSetId: sets[0]?.id, version: 1 });
    const [doc] = await t.db.select().from(workDocuments).where(eq(workDocuments.workId, w1.id));
    expect(doc?.doc).toMatchObject({ representativeFileSetId: sets[0]?.id });
    const events = await t.db.select().from(outbox).where(eq(outbox.aggregateId, w1.id));
    expect(events.map((e) => e.payload)).toEqual([
      { id: w1.id, version: 1, change: 'created', actor: 'curator' },
    ]);

    // Retried with the same execution: nothing new, and the version stays.
    const again = await startProcessing(t.db, batch.id, EXECUTION);
    expect(again).toMatchObject({ createdWorks: 0, createdFileSets: 0, failedRows: 0 });
    expect(again.batch.version).toBe(started.batch.version);
    expect(
      (
        await t.db
          .select({ n: sql<number>`count(*)::int` })
          .from(works)
          .where(sql`${works.accessionNumber} like ${`%-${unique}`}`)
      )[0]?.n,
    ).toBe(3);
  });

  it('lists the file sets to process in sheet order, a page at a time', async () => {
    const batch = await approve(sheet());
    await startProcessing(t.db, batch.id, EXECUTION);
    const items = await allItems(batch.id);
    expect(items.map((i) => [i.row, i.role, i.workType, i.mime, i.size])).toEqual([
      [2, 'A', 'image', 'image/tiff', 1234],
      [3, 'A', 'image', 'image/tiff', 1234],
      [4, 'P', 'image', 'image/tiff', 1234],
      [5, 'A', 'image', 'image/tiff', 1234],
      [6, 'A', 'image', 'image/tiff', 1234],
    ]);
    expect(items[0]).toMatchObject({
      batchId: batch.id,
      actor: 'curator',
      key: expect.stringMatching(/^batches\/b\/files\/F1a-\d+\.tif$/) as string,
      etag: expect.stringMatching(/^"etag-F1a/) as string,
    });
    expect(new Set(items.map((i) => i.fileSetId)).size).toBe(5);
  });

  it('fails the rows of a work whose accession number was taken since approval', async () => {
    const specs = sheet();
    const batch = await approve(specs);
    await createWork(
      t.db,
      { accessionNumber: specs[1].work, mods: { titleInfo: [{ title: 'Sneaked in' }] } },
      actor,
    );
    const started = await startProcessing(t.db, batch.id, EXECUTION);
    expect(started).toMatchObject({ createdWorks: 2, createdFileSets: 4, failedRows: 1 });
    const row3 = (await rowsOf(batch.id)).find((r) => r.rowNumber === 3);
    expect(row3).toMatchObject({ status: 'failed', workId: null, fileSetId: null });
    expect(row3?.errors).toEqual([
      expect.objectContaining({ code: 'work-exists', column: 'work_accession_number' }),
    ]);
    expect((await allItems(batch.id)).map((i) => i.row)).toEqual([2, 4, 5, 6]);
  });

  it('refuses batches that are not approved or already finished', async () => {
    const { batch } = await createBatch(t.db, {}, actor);
    await expect(startProcessing(t.db, batch.id, EXECUTION)).rejects.toBeInstanceOf(
      InvalidStateError,
    );
    const approved = await approve(sheet());
    await startProcessing(t.db, approved.id, EXECUTION);
    await finishProcessing(t.db, approved.id);
    await expect(startProcessing(t.db, approved.id, EXECUTION)).rejects.toBeInstanceOf(
      InvalidStateError,
    );
  });

  it('takes over a running batch under a new execution', async () => {
    const batch = await approve(sheet());
    const first = await startProcessing(t.db, batch.id, EXECUTION);
    const second = await startProcessing(t.db, batch.id, `${EXECUTION}-2`);
    expect(second.batch).toMatchObject({
      sfnArn: `${EXECUTION}-2`,
      version: first.batch.version + 1,
    });
    expect(second.createdWorks).toBe(0);
  });
});

describe('file set steps', () => {
  it('records attempts and returns the stored result once a step is done', async () => {
    const batch = await approve(sheet());
    await startProcessing(t.db, batch.id, EXECUTION);
    const [item] = await allItems(batch.id);
    if (!item) throw new Error('no item');

    expect(await beginStep(t.db, item.fileSetId, 'digest')).toEqual({ attempt: 1 });
    await failStep(t.db, item.fileSetId, 'digest', { name: 'Error', message: 'socket hang up' });
    expect((await listFileSetSteps(t.db, item.fileSetId))[0]).toMatchObject({
      step: 'digest',
      status: 'failed',
      attempts: 1,
      error: { name: 'Error', message: 'socket hang up' },
    });
    expect(await beginStep(t.db, item.fileSetId, 'digest')).toEqual({ attempt: 2 });
    await completeStep(t.db, item.fileSetId, 'digest', {
      status: 'succeeded',
      output: { sha256: 'x' },
    });
    expect(await beginStep(t.db, item.fileSetId, 'digest')).toEqual({
      done: { status: 'succeeded', output: { sha256: 'x' } },
    });
    const [step] = await listFileSetSteps(t.db, item.fileSetId);
    expect(step).toMatchObject({ status: 'succeeded', attempts: 2, error: null });

    await beginStep(t.db, item.fileSetId, 'mime');
    await completeStep(t.db, item.fileSetId, 'mime', { status: 'skipped', output: {} });
    expect(await beginStep(t.db, item.fileSetId, 'mime')).toEqual({
      done: { status: 'skipped', output: {} },
    });
    expect((await listFileSetSteps(t.db, item.fileSetId)).map((s) => s.step)).toEqual([
      'mime',
      'digest',
    ]);
  });
});

describe('finalize, mark failed, finish', () => {
  it('completes file sets once and ends the batch completed_with_errors', async () => {
    const batch = await approve(sheet());
    await startProcessing(t.db, batch.id, EXECUTION);
    const items = await allItems(batch.id);
    const [a, b, p, c, bad] = items as [
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
    ];
    for (const item of [a, b, p, c]) {
      expect(await finalizeFileSet(t.db, item, facts(item))).toEqual({ changed: true });
    }
    expect(await finalizeFileSet(t.db, a, facts(a))).toEqual({ changed: false });
    expect(
      await markFileSetFailed(t.db, bad, { code: 'image-unreadable', message: 'corrupt' }),
    ).toEqual({ changed: true });
    // A late Catch for a file set that did complete changes nothing.
    expect(await markFileSetFailed(t.db, a, { code: 'step-failed', message: 'late' })).toEqual({
      changed: false,
    });

    const [fileSet] = await t.db.select().from(fileSets).where(eq(fileSets.id, a.fileSetId));
    expect(fileSet).toMatchObject({
      status: 'complete',
      mime: 'image/tiff',
      mediaKind: 'image',
      size: 1234,
      sha256: 'a'.repeat(64),
      masterKey: `masters/${a.fileSetId}.tif`,
      pyramidKey: `pyramids/${a.fileSetId}.tif`,
      width: 16,
      height: 12,
      exif: { Make: 'Scanner' },
    });
    const [preservation] = await t.db.select().from(fileSets).where(eq(fileSets.id, p.fileSetId));
    expect(preservation).toMatchObject({ status: 'complete', pyramidKey: null, width: null });
    const events = await t.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, a.workId), eq(outbox.eventType, 'work.changed')));
    expect(events.map((e) => (e.payload as { change: string }).change)).toEqual([
      'created',
      'file-set-added',
      'file-set-added',
      'file-set-added',
    ]);
    expect((await listFileSetSteps(t.db, a.fileSetId)).map((s) => [s.step, s.status])).toEqual([
      ['finalize', 'succeeded'],
    ]);

    const finished = await finishProcessing(t.db, batch.id, { reportKey: 'results/manifest.json' });
    expect(finished).toMatchObject({
      status: 'completed_with_errors',
      okCount: 4,
      errorCount: 1,
      reportKey: 'results/manifest.json',
    });
    const rows = await rowsOf(batch.id);
    expect(rows.map((r) => r.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'failed',
    ]);
    expect(rows[4]?.errors).toEqual([{ code: 'image-unreadable', message: 'corrupt' }]);
    // Finishing again is a no-op.
    expect(await finishProcessing(t.db, batch.id)).toEqual(finished);
    expect((await getBatch(t.db, batch.id))?.version).toBe(finished.version);
  });

  it('completes a batch whose rows all succeeded', async () => {
    const batch = await approve(sheet().slice(0, 2));
    await startProcessing(t.db, batch.id, EXECUTION);
    for (const item of await allItems(batch.id)) {
      await finalizeFileSet(t.db, item, facts(item));
    }
    expect(await finishProcessing(t.db, batch.id)).toMatchObject({
      status: 'completed',
      okCount: 2,
      errorCount: 0,
    });
  });

  it('fails the batch and its unfinished rows when the workflow failed', async () => {
    const batch = await approve(sheet());
    await startProcessing(t.db, batch.id, EXECUTION);
    const [first] = await allItems(batch.id);
    if (!first) throw new Error('no item');
    await finalizeFileSet(t.db, first, facts(first));
    const failure = { code: 'workflow-failed', message: 'States.Timeout' };
    const finished = await finishProcessing(t.db, batch.id, { failure });
    expect(finished).toMatchObject({ status: 'failed', okCount: 1, errorCount: 4 });
    expect(finished.issues).toEqual([failure]);
    const rows = await rowsOf(batch.id);
    expect(rows[1]?.errors).toEqual([
      expect.objectContaining({
        code: 'not-processed',
        message: expect.stringContaining('States.Timeout') as string,
      }),
    ]);
    const sets = await t.db
      .select({ status: fileSets.status })
      .from(fileSets)
      .where(eq(fileSets.id, rows[1]?.fileSetId ?? ''));
    expect(sets).toEqual([{ status: 'failed' }]);
  });

  it('fails an approved batch whose workflow failed before it started', async () => {
    const batch = await approve(sheet().slice(0, 1));
    const finished = await finishProcessing(t.db, batch.id, {
      failure: { code: 'workflow-failed', message: 'boom' },
    });
    expect(finished).toMatchObject({ status: 'failed', okCount: 0, errorCount: 1 });
  });
});

describe('completion options (ADR 0044)', () => {
  async function eventsOf(id: string) {
    const rows = await t.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, id))
      .orderBy(outbox.id);
    return rows.map((row) => row.payload);
  }

  it('publishes and adds each work when its last file set is finalized, not before', async () => {
    const collection = await createCollection(
      t.db,
      { slug: `done-${unique}`, title: 'Done' },
      actor,
    );
    const batch = await approve(sheet(), {
      publishOnCompletion: true,
      collectionId: collection.id,
    });
    expect(batch).toMatchObject({ publishOnCompletion: true, collectionId: collection.id });
    await startProcessing(t.db, batch.id, EXECUTION);
    const [a, b, p, c, bad] = (await allItems(batch.id)) as [
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
      ProcessingItem,
    ];
    const members = async () =>
      (
        await t.db
          .select()
          .from(collectionWorks)
          .where(eq(collectionWorks.collectionId, collection.id))
          .orderBy(collectionWorks.position)
      ).map((m) => [m.workId, m.position]);

    // W1 has three file sets: one finalized leaves it as it was.
    await finalizeFileSet(t.db, a, facts(a));
    expect(await getWork(t.db, a.workId)).toMatchObject({ published: false, version: 1 });
    expect(await members()).toEqual([]);

    // W2's only file set completes it.
    await finalizeFileSet(t.db, b, facts(b));
    const w2 = await getWork(t.db, b.workId);
    expect(w2).toMatchObject({ published: true, version: 2, updatedBy: actor.username });
    expect(await members()).toEqual([[b.workId, 1]]);
    expect(await eventsOf(b.workId)).toEqual([
      expect.objectContaining({ change: 'created', version: 1 }),
      expect.objectContaining({
        change: 'file-set-added',
        version: 1,
        fileSetId: b.fileSetId,
        mediaKind: 'image',
        batchId: batch.id,
      }),
      { id: b.workId, version: 2, change: 'updated', actor: actor.username, fields: ['published'] },
    ]);
    const [revision] = await t.db
      .select()
      .from(workRevisions)
      .where(and(eq(workRevisions.workId, b.workId), eq(workRevisions.version, 2)));
    expect(revision?.snapshot).toMatchObject({ published: true, version: 2 });
    // The document was rebuilt with the work as published.
    const [document] = await t.db
      .select({ doc: workDocuments.doc })
      .from(workDocuments)
      .where(eq(workDocuments.workId, b.workId));
    expect(document?.doc).toMatchObject({ published: true });

    await finalizeFileSet(t.db, p, facts(p));
    expect(await getWork(t.db, a.workId)).toMatchObject({ published: false });
    await finalizeFileSet(t.db, c, facts(c));
    expect(await getWork(t.db, a.workId)).toMatchObject({ published: true, version: 2 });
    expect(await members()).toEqual([
      [b.workId, 1],
      [a.workId, 2],
    ]);
    const memberEvents = (await eventsOf(collection.id)).filter((e) => e['change'] !== 'created');
    expect(memberEvents).toEqual([
      {
        id: collection.id,
        version: 1,
        change: 'member-added',
        actor: actor.username,
        workId: b.workId,
      },
      {
        id: collection.id,
        version: 1,
        change: 'member-added',
        actor: actor.username,
        workId: a.workId,
      },
    ]);

    // A failed file set leaves its work unpublished and out of the collection.
    await markFileSetFailed(t.db, bad, { code: 'image-unreadable', message: 'corrupt' });
    await finishProcessing(t.db, batch.id);
    expect(await getWork(t.db, bad.workId)).toMatchObject({ published: false, version: 1 });
    expect(await members()).toHaveLength(2);

    // Finalizing again changes nothing.
    await finalizeFileSet(t.db, c, facts(c));
    expect(await getWork(t.db, a.workId)).toMatchObject({ version: 2 });
    expect(await members()).toHaveLength(2);
  });

  it('only adds to the collection without publishing, and skips a collection deleted since', async () => {
    const kept = await createCollection(t.db, { slug: `kept-${unique}`, title: 'Kept' }, actor);
    const rows = sheet().slice(0, 2);
    const batch = await approve(rows, { collectionId: kept.id });
    await startProcessing(t.db, batch.id, EXECUTION);
    const [first, second] = (await allItems(batch.id)) as [ProcessingItem, ProcessingItem];
    await finalizeFileSet(t.db, first, facts(first));
    expect(await getWork(t.db, first.workId)).toMatchObject({ published: false, version: 1 });
    const current = await getCollection(t.db, kept.id);
    await deleteCollection(t.db, kept.id, current?.version ?? 0, actor);
    expect((await getBatch(t.db, batch.id))?.collectionId).toBeNull();
    expect(await finalizeFileSet(t.db, second, facts(second))).toEqual({ changed: true });
    expect(await getWork(t.db, second.workId)).toMatchObject({ published: false, version: 1 });
  });

  it('refuses a missing collection, and other options when approving again', async () => {
    await expect(approve(sheet().slice(0, 1), { collectionId: MISSING_ID })).rejects.toBeInstanceOf(
      InvalidReferenceError,
    );
    const batch = await approve(sheet().slice(0, 1), { publishOnCompletion: true });
    // Again at the new version: with the same options, or none, a no-op.
    for (const options of [{}, { publishOnCompletion: true }, { collectionId: null }]) {
      const again = await approveBatch(t.db, batch.id, batch.version, actor, options);
      expect(again).toMatchObject({ changed: false, batch: { publishOnCompletion: true } });
    }
    await expect(
      approveBatch(t.db, batch.id, batch.version, actor, { publishOnCompletion: false }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('stores the processing options resolved: transcription off unless asked for', async () => {
    const off = await approve(sheet().slice(0, 1));
    expect(off.processing).toEqual({ transcribe: false });
    const alsoOff = await approve(sheet().slice(0, 1), { processing: {} });
    expect(alsoOff.processing).toEqual({ transcribe: false });
    const on = await approve(sheet().slice(0, 1), { processing: { transcribe: true } });
    expect(on.processing).toEqual({ transcribe: true });
    const [stored] = await t.db
      .select({ processing: ingestBatches.processing })
      .from(ingestBatches)
      .where(eq(ingestBatches.id, on.id));
    expect(stored?.processing).toEqual({ transcribe: true });
  });

  it('refuses other processing options when approving again', async () => {
    const batch = await approve(sheet().slice(0, 1), { processing: { transcribe: true } });
    for (const options of [{}, { processing: {} }, { processing: { transcribe: true } }]) {
      const again = await approveBatch(t.db, batch.id, batch.version, actor, options);
      expect(again).toMatchObject({ changed: false, batch: { processing: { transcribe: true } } });
    }
    await expect(
      approveBatch(t.db, batch.id, batch.version, actor, { processing: { transcribe: false } }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('resolveBatchProcessing', () => {
  it('fills defaults and drops unknown keys', () => {
    expect(resolveBatchProcessing(undefined)).toEqual({ transcribe: false });
    expect(resolveBatchProcessing({})).toEqual({ transcribe: false });
    expect(resolveBatchProcessing({ transcribe: true, later: 'x' })).toEqual({ transcribe: true });
    expect(resolveBatchProcessing({ transcribe: 'yes' })).toEqual({ transcribe: false });
  });
});
