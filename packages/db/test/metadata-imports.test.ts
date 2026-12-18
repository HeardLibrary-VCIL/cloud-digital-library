import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyImportChunk,
  createImport,
  createWork,
  failImport,
  finishImport,
  getImport,
  getWork,
  InvalidStateError,
  JOB_STALE_AFTER_SECONDS,
  listImportRows,
  listImports,
  listWorkRevisions,
  loadWorksForImport,
  metadataImports,
  outbox,
  recordImportValidation,
  startImport,
  updateWork,
  workDocuments,
  type ValidatedImportRow,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const curator = { username: 'curator' };
const importer = { username: 'importer' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let counter = 0;
async function newWork(title: string) {
  counter += 1;
  return createWork(
    t.db,
    { accessionNumber: `IMP-${String(counter)}`, mods: { titleInfo: [{ title }] } },
    curator,
  );
}

function validRow(row: number, workId: string, version = 1): ValidatedImportRow {
  return {
    row,
    status: 'valid',
    workId,
    accessionNumber: null,
    expectedVersion: version,
    errors: [],
  };
}

async function startedImport() {
  const created = await createImport(t.db, { label: 'edits' }, curator);
  return startImport(t.db, created.id, importer);
}

describe('metadata imports', () => {
  it('start once, as the starting user', async () => {
    const created = await createImport(t.db, { label: 'once' }, curator);
    expect(created).toMatchObject({ status: 'created', version: 1, createdBy: 'curator' });
    const started = await startImport(t.db, created.id, importer);
    expect(started).toMatchObject({ status: 'validating', version: 2, startedBy: 'importer' });
    await expect(startImport(t.db, created.id, importer)).rejects.toBeInstanceOf(InvalidStateError);
  });

  it('record an invalid validation with every row and change nothing', async () => {
    const work = await newWork('Untouched');
    const started = await startedImport();
    const recorded = await recordImportValidation(t.db, started.id, started.version, {
      issues: [],
      rows: [
        validRow(2, work.id),
        {
          row: 3,
          status: 'invalid',
          workId: null,
          accessionNumber: null,
          expectedVersion: null,
          errors: [{ code: 'work-missing', message: 'no such work', row: 3, column: 'id' }],
        },
      ],
    });
    expect(recorded).toMatchObject({ status: 'invalid', rowCount: 2, errorCount: 1, version: 3 });
    expect(recorded?.finishedAt).toBeInstanceOf(Date);
    const rows = await listImportRows(t.db, started.id, { limit: 10 });
    expect(rows.items.map((r) => [r.rowNumber, r.status])).toEqual([
      [2, 'valid'],
      [3, 'invalid'],
    ]);
    const invalid = await listImportRows(t.db, started.id, { limit: 10, status: 'invalid' });
    expect(invalid.items[0]?.errors[0]?.code).toBe('work-missing');
    // A second delivery of the same run is superseded.
    expect(
      await recordImportValidation(t.db, started.id, started.version, { issues: [], rows: [] }),
    ).toBeUndefined();
    expect(await applyImportChunk(t.db, started.id, 3, [], importer)).toBeUndefined();
    expect((await getWork(t.db, work.id))?.version).toBe(1);
  });

  it('apply changes with revisions, documents and events; a stale work fails its row', async () => {
    const a = await newWork('First draft');
    const b = await newWork('Second draft');
    const c = await newWork('Unchanged');
    const started = await startedImport();
    const applying = await recordImportValidation(t.db, started.id, started.version, {
      issues: [],
      rows: [validRow(2, a.id), validRow(3, b.id), { ...validRow(4, c.id), status: 'unchanged' }],
    });
    expect(applying).toMatchObject({ status: 'applying', unchangedCount: 1, errorCount: 0 });
    if (!applying) throw new Error('not applying');

    // Someone edits b after validation: the import must keep their edit.
    await updateWork(t.db, b.id, 1, { mods: { titleInfo: [{ title: 'Their edit' }] } }, curator);

    const result = await applyImportChunk(
      t.db,
      started.id,
      applying.version,
      [
        {
          row: 2,
          workId: a.id,
          expectedVersion: 1,
          mods: {
            titleInfo: [{ title: 'Final title' }],
            originInfo: { dateCreated: '1910/1915' },
          },
        },
        { row: 3, workId: b.id, expectedVersion: 1, mods: { titleInfo: [{ title: 'Mine' }] } },
      ],
      importer,
    );
    expect(result).toEqual({ updated: 1, failed: 1 });

    const updated = await getWork(t.db, a.id);
    expect(updated).toMatchObject({
      version: 2,
      updatedBy: 'importer',
      yearStart: 1910,
      yearEnd: 1915,
      mods: { titleInfo: [{ title: 'Final title' }] },
    });
    const revisions = await listWorkRevisions(t.db, a.id, { limit: 10 });
    expect(revisions.items.map((r) => [r.version, r.createdBy])).toEqual([
      [2, 'importer'],
      [1, 'curator'],
    ]);
    const [doc] = await t.db.select().from(workDocuments).where(eq(workDocuments.workId, a.id));
    expect(JSON.stringify(doc?.doc)).toContain('Final title');
    const events = await t.db.select().from(outbox).where(eq(outbox.aggregateId, a.id));
    expect(events.map((e) => e.payload)).toContainEqual({
      id: a.id,
      version: 2,
      change: 'updated',
      actor: 'importer',
      fields: ['mods'],
    });
    expect((await getWork(t.db, b.id))?.mods).toEqual({ titleInfo: [{ title: 'Their edit' }] });

    const rows = await listImportRows(t.db, started.id, { limit: 10 });
    expect(rows.items.map((r) => [r.rowNumber, r.status, r.newVersion])).toEqual([
      [2, 'updated', 2],
      [3, 'failed', null],
      [4, 'unchanged', null],
    ]);
    expect(rows.items[1]?.errors[0]?.code).toBe('version-stale');

    const finished = await finishImport(t.db, started.id, applying.version);
    expect(finished).toMatchObject({
      status: 'completed_with_errors',
      updatedCount: 1,
      errorCount: 1,
      unchangedCount: 1,
    });
    expect(await finishImport(t.db, started.id, applying.version)).toBeUndefined();
  });

  it('complete without errors when every change applies', async () => {
    const work = await newWork('Before');
    const started = await startedImport();
    const applying = await recordImportValidation(t.db, started.id, started.version, {
      issues: [],
      rows: [validRow(2, work.id)],
    });
    if (!applying) throw new Error('not applying');
    await applyImportChunk(
      t.db,
      started.id,
      applying.version,
      [{ row: 2, workId: work.id, expectedVersion: 1, mods: { titleInfo: [{ title: 'After' }] } }],
      importer,
    );
    expect(await finishImport(t.db, started.id, applying.version)).toMatchObject({
      status: 'completed',
      updatedCount: 1,
    });
  });

  it('fail with a job-failed issue, and expire when the job stops reporting', async () => {
    const failing = await startedImport();
    expect(await failImport(t.db, failing.id, 'the sheet could not be read', 99)).toBeUndefined();
    const failed = await failImport(t.db, failing.id, 'the sheet could not be read');
    expect(failed?.status).toBe('failed');
    expect(failed?.issues).toEqual([
      { code: 'job-failed', message: 'the sheet could not be read' },
    ]);

    const stuck = await startedImport();
    await t.db
      .update(metadataImports)
      .set({ updatedAt: sql`now() - make_interval(secs => ${JOB_STALE_AFTER_SECONDS + 1})` })
      .where(eq(metadataImports.id, stuck.id));
    const expired = await getImport(t.db, stuck.id);
    expect(expired?.status).toBe('failed');
    expect(expired?.issues[0]?.code).toBe('job-failed');
  });

  it('list newest first and load works for validation', async () => {
    const page = await listImports(t.db, { limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    const work = await newWork('Loaded');
    const loaded = await loadWorksForImport(t.db, [
      work.id,
      work.id,
      '01890000-0000-7000-8000-000000000000',
    ]);
    expect([...loaded.keys()]).toEqual([work.id]);
    expect(loaded.get(work.id)).toMatchObject({
      version: 1,
      accessionNumber: work.accessionNumber,
    });
  });
});
