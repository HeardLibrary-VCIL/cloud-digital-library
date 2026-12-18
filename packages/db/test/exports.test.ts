import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  claimExport,
  completeExport,
  countExportWorks,
  createCollection,
  createExport,
  createWork,
  exportWorks,
  failExport,
  getExport,
  JOB_STALE_AFTER_SECONDS,
  listExports,
  metadataExports,
  recordExportProgress,
  type ExportSelection,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'curator' };

let t: TestDatabase;
const ids: string[] = [];
let collectionId: string;

beforeAll(async () => {
  t = await createTestDatabase();
  for (const [accession, title] of [
    ['EXP-001', 'Flatirons in snow'],
    ['EXP-002', 'Boulder Creek'],
    ['EXP-003', 'Flatirons at dusk'],
  ] as const) {
    ids.push(
      (
        await createWork(
          t.db,
          { accessionNumber: accession, mods: { titleInfo: [{ title }] } },
          actor,
        )
      ).id,
    );
  }
  const collection = await createCollection(
    t.db,
    { slug: 'creek', title: 'Creek', visibility: 'public', published: true },
    actor,
  );
  collectionId = collection.id;
  await addCollectionWork(t.db, collection.id, ids[1] ?? '', undefined, actor);
});
afterAll(async () => {
  await t.close();
});

async function all(selection: ExportSelection, pageSize?: number) {
  const pages = [];
  for await (const page of exportWorks(t.db, selection, pageSize)) pages.push(page);
  return pages;
}

describe('export selection', () => {
  it('matches every work, keywords, accession prefixes, collections and ids', async () => {
    expect(await countExportWorks(t.db, {})).toBe(3);
    expect(await countExportWorks(t.db, { q: 'flatirons' })).toBe(2);
    expect(await countExportWorks(t.db, { q: 'EXP-00' })).toBe(3);
    expect(await countExportWorks(t.db, { collectionId })).toBe(1);
    expect(await countExportWorks(t.db, { workIds: [ids[0] ?? '', ids[2] ?? ''] })).toBe(2);
    expect(await countExportWorks(t.db, { q: 'flatirons', workIds: [ids[0] ?? ''] })).toBe(1);
    expect(await countExportWorks(t.db, { workIds: [] })).toBe(0);
  });

  it('pages through the works in id order with their version and record', async () => {
    const pages = await all({}, 2);
    expect(pages.map((page) => page.length)).toEqual([2, 1]);
    expect(pages.flat().map((work) => work.id)).toEqual(ids);
    expect(pages[0]?.[0]).toEqual({
      id: ids[0],
      accessionNumber: 'EXP-001',
      version: 1,
      mods: { titleInfo: [{ title: 'Flatirons in snow' }] },
    });
    expect(await all({ q: 'nothing matches this' })).toEqual([]);
  });
});

describe('export jobs', () => {
  it('are claimed once, report progress under the claimed version and complete', async () => {
    const created = await createExport(
      t.db,
      { format: 'csv', selection: { q: 'flatirons' } },
      actor,
    );
    expect(created).toMatchObject({ status: 'queued', version: 1, createdBy: 'curator' });

    const claimed = await claimExport(t.db, created.id, created.version);
    expect(claimed).toMatchObject({ status: 'running', version: 2 });
    expect(claimed?.startedAt).toBeInstanceOf(Date);
    // A second delivery of the same invocation finds nothing to claim.
    expect(await claimExport(t.db, created.id, created.version)).toBeUndefined();

    expect(
      await recordExportProgress(t.db, created.id, 2, { workCount: 2, processedCount: 1 }),
    ).toBe(true);
    expect(
      await recordExportProgress(t.db, created.id, 1, { workCount: 2, processedCount: 1 }),
    ).toBe(false);

    const done = await completeExport(t.db, created.id, 2, {
      resultKey: `exports/${created.id}/works.csv`,
      resultSize: 1234,
      workCount: 2,
    });
    expect(done).toMatchObject({
      status: 'completed',
      workCount: 2,
      processedCount: 2,
      resultSize: 1234,
      version: 3,
    });
    expect(done?.finishedAt).toBeInstanceOf(Date);
    // Finished exports cannot fail any more.
    expect(await failExport(t.db, created.id, 'late')).toBeUndefined();
  });

  it('fail with a message, and are expired when their job stops reporting', async () => {
    const failing = await createExport(t.db, { format: 'mods', selection: {} }, actor);
    expect(await failExport(t.db, failing.id, 'too many works', 7)).toBeUndefined();
    expect(await failExport(t.db, failing.id, 'too many works')).toMatchObject({
      status: 'failed',
      error: 'too many works',
    });

    const stuck = await createExport(t.db, { format: 'csv', selection: {} }, actor);
    await claimExport(t.db, stuck.id, stuck.version);
    await t.db
      .update(metadataExports)
      .set({
        updatedAt: sql`now() - make_interval(secs => ${JOB_STALE_AFTER_SECONDS + 1})`,
      })
      .where(eq(metadataExports.id, stuck.id));
    expect(await getExport(t.db, stuck.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('stopped') as unknown,
    });
    // The dead job's late progress is refused.
    expect(await recordExportProgress(t.db, stuck.id, 2, { workCount: 1, processedCount: 1 })).toBe(
      false,
    );
  });

  it('are listed newest first with keyset pages', async () => {
    const first = await listExports(t.db, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const rest = await listExports(t.db, { limit: 10, before: first.items.at(-1)?.id });
    const all = [...first.items, ...rest.items].map((e) => e.id);
    expect(all).toEqual([...all].sort().reverse());
    expect(await getExport(t.db, '01890000-0000-7000-8000-000000000000')).toBeUndefined();
  });
});
