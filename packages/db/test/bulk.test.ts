import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionMembersPage,
  addCollectionWork,
  BULK_PAGE_SIZE,
  collectionWorks,
  createBatch,
  createCollection,
  createWork,
  getWork,
  NotFoundError,
  outbox,
  removeCollectionMembersPage,
  revisionSnapshot,
  revisionSnapshotSql,
  rowsOf,
  runBulkPages,
  searchWorks,
  setWorksPublishedPage,
  updateCollection,
  updateWork,
  workDocuments,
  workRevisions,
  works,
  type BulkPage,
  type BulkSelection,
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

let unique = 0;

/** `n` public, unpublished works made in SQL (no documents yet), in id order. */
async function seedWorks(n: number, title = 'Bulk view'): Promise<string[]> {
  const prefix = `BULK-${(unique += 1)}`;
  const rows = rowsOf<{ id: string }>(
    await t.db.execute(sql`
      insert into works (accession_number, mods, profile_version, visibility, created_by,
        updated_by)
      select ${prefix} || '-' || g, jsonb_build_object('titleInfo',
          jsonb_build_array(jsonb_build_object('title', ${title}::text || ' ' || g))),
        '1', 'public', 'seed', 'seed'
      from generate_series(1, ${n}) as g
      returning id`),
  );
  return rows.map((row) => row.id).sort();
}

/** A batch whose rows created these works (two rows per work, as a work with two files). */
async function batchOf(workIds: readonly string[]): Promise<string> {
  const { batch } = await createBatch(t.db, { label: 'bulk' }, actor);
  await t.db.execute(sql`
    insert into ingest_rows (batch_id, row_number, status, data, work_id)
    select ${batch.id}::uuid, 2 + g.n, 'completed', '{"cells":{}}'::jsonb, g.id::uuid
    from jsonb_array_elements_text(${JSON.stringify(workIds.flatMap((id) => [id, id]))}::jsonb)
      with ordinality as g(id, n)`);
  return batch.id;
}

async function events(after: number, eventType: string) {
  return t.db
    .select()
    .from(outbox)
    .where(and(gt(outbox.id, after), eq(outbox.eventType, eventType)))
    .orderBy(asc(outbox.id));
}

async function lastOutboxId(): Promise<number> {
  const [row] = rowsOf<{ id: number | null }>(
    await t.db.execute(sql`select max(id)::int as id from outbox`),
  );
  return row?.id ?? 0;
}

async function publishedCount(ids: readonly string[]): Promise<number> {
  const [row] = rowsOf<{ n: number }>(
    await t.db.execute(sql`
      select count(*)::int as n from works
      where published and id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`),
  );
  return row?.n ?? 0;
}

/** Runs every page of a selection, as a client following continuations would. */
async function runAll(page: (after: string | undefined) => Promise<BulkPage>) {
  const pages: BulkPage[] = [];
  let after: string | undefined;
  do {
    const result = await page(after);
    pages.push(result);
    after = result.next;
  } while (after !== undefined);
  return pages;
}

const publish =
  (selection: BulkSelection, published = true) =>
  (after: string | undefined) =>
    setWorksPublishedPage(t.db, { selection, after, actor, published });

describe('revisionSnapshotSql', () => {
  it('builds the snapshot revisionSnapshot builds', async () => {
    const work = await createWork(
      t.db,
      {
        accessionNumber: 'SNAP-1',
        mods: { titleInfo: [{ title: 'Snapshot' }], originInfo: { dateCreated: '1898~' } },
        behavior: 'paged',
      },
      actor,
    );
    const [row] = rowsOf<{ snapshot: unknown }>(
      await t.db.execute(
        sql`select ${revisionSnapshotSql('w')} as snapshot from works as w where w.id = ${work.id}::uuid`,
      ),
    );
    const snapshot =
      typeof row?.snapshot === 'string' ? (JSON.parse(row.snapshot) as unknown) : row?.snapshot;
    const current = await getWork(t.db, work.id);
    if (!current) throw new Error('work missing');
    expect(snapshot).toEqual(revisionSnapshot(current));
  });
});

describe('setWorksPublishedPage', () => {
  it('publishes the named works a page at a time, with revisions, documents and events', async () => {
    const ids = await seedWorks(7, 'Paged publish');
    const before = await lastOutboxId();
    const selection = { workIds: [...ids, MISSING] };
    const pages = await runAll((after) =>
      setWorksPublishedPage(t.db, { selection, after, actor, published: true, limit: 3 }),
    );
    // Eight ids, three a page; the one that is no work sorts first.
    expect(pages.map((p) => [p.matched, p.changed, p.missing.length])).toEqual([
      [2, 2, 1],
      [3, 3, 0],
      [2, 2, 0],
    ]);
    expect(pages[0]?.missing).toEqual([MISSING]);
    expect(pages.map((p) => p.next)).toEqual([ids[1], ids[4], undefined]);
    expect(await publishedCount(ids)).toBe(7);

    for (const id of ids) {
      const work = await getWork(t.db, id);
      expect(work).toMatchObject({ published: true, version: 2, updatedBy: 'curator' });
      const [revision] = await t.db
        .select()
        .from(workRevisions)
        .where(and(eq(workRevisions.workId, id), eq(workRevisions.version, 2)));
      if (!work) throw new Error('work missing');
      expect(revision).toMatchObject({ createdBy: 'curator', snapshot: revisionSnapshot(work) });
    }
    const published = await events(before, 'work.changed');
    expect(published.map((e) => e.payload)).toEqual(
      ids.map((id) => ({
        id,
        version: 2,
        change: 'updated',
        actor: 'curator',
        fields: ['published'],
      })),
    );
    expect(published.map((e) => [e.aggregate, e.aggregateId, e.aggregateVersion])).toEqual(
      ids.map((id) => ['work', id, 2]),
    );
    // The documents were rebuilt: the works are found.
    expect((await searchWorks(t.db, { q: 'paged publish', limit: 10 })).total).toBe(7);
  });

  it('replays as a no-op and unpublishes', async () => {
    const ids = await seedWorks(4, 'Replayed publish');
    await runAll(publish({ workIds: ids }));
    const before = await lastOutboxId();
    const replay = await runAll(publish({ workIds: ids }));
    expect(replay).toEqual([{ matched: 4, changed: 0, missing: [] }]);
    expect(await events(before, 'work.changed')).toEqual([]);
    expect((await getWork(t.db, ids[0] ?? ''))?.version).toBe(2);

    const [single] = ids;
    if (single === undefined) throw new Error('no work');
    const unpublished = await runAll(publish({ workIds: ids }, false));
    expect(unpublished).toEqual([{ matched: 4, changed: 4, missing: [] }]);
    expect(await publishedCount(ids)).toBe(0);
    expect((await getWork(t.db, single))?.version).toBe(3);
    expect((await searchWorks(t.db, { q: 'replayed publish', limit: 10 })).total).toBe(0);
  });

  it('changes only works not yet so, and a bumped version makes an older If-Match stale', async () => {
    const [first, second] = await seedWorks(2);
    if (first === undefined || second === undefined) throw new Error('no works');
    const edited = await updateWork(t.db, first, 1, { published: true }, actor);
    const result = await runAll(publish({ workIds: [first, second] }));
    expect(result).toEqual([{ matched: 2, changed: 1, missing: [] }]);
    expect((await getWork(t.db, first))?.version).toBe(edited.version);
    // An edit based on the version read before the bulk write fails instead of overwriting it.
    await expect(updateWork(t.db, second, 1, { published: false }, actor)).rejects.toMatchObject({
      name: 'PreconditionFailedError',
    });
  });

  it("publishes a batch's works, each once however many rows it has", async () => {
    const ids = await seedWorks(5);
    const batchId = await batchOf(ids);
    const pages = await runAll((after) =>
      setWorksPublishedPage(t.db, {
        selection: { batchId },
        after,
        actor,
        published: true,
        limit: 2,
      }),
    );
    expect(pages.map((p) => [p.matched, p.changed])).toEqual([
      [2, 2],
      [2, 2],
      [1, 1],
    ]);
    expect(await publishedCount(ids)).toBe(5);
    await expect(
      setWorksPublishedPage(t.db, {
        selection: { batchId: MISSING },
        actor,
        published: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it(`publishes 2,600 works of a batch in ${BULK_PAGE_SIZE}-work pages`, async () => {
    const ids = await seedWorks(2_600, 'Large batch');
    const batchId = await batchOf(ids);
    const before = await lastOutboxId();
    const pages = await runAll(publish({ batchId }));
    expect(pages.map((p) => p.changed)).toEqual([500, 500, 500, 500, 500, 100]);
    expect(await publishedCount(ids)).toBe(2_600);
    const [count] = rowsOf<{ n: number; works: number }>(
      await t.db.execute(sql`
        select count(*)::int as n, count(distinct aggregate_id)::int as works from outbox
        where id > ${before} and event_type = 'work.changed'`),
    );
    expect(count).toEqual({ n: 2_600, works: 2_600 });
    const [documents] = rowsOf<{ n: number }>(
      await t.db.execute(sql`
        select count(*)::int as n from work_documents as d
        join works as w on w.id = d.work_id
        where w.accession_number like ${'BULK-' + String(unique) + '-%'} and d.is_public`),
    );
    expect(documents?.n).toBe(2_600);
    // Restarting from the beginning changes nothing.
    const replay = await runAll(publish({ batchId }));
    expect(replay.reduce((n, p) => n + p.changed, 0)).toBe(0);
    expect(replay.reduce((n, p) => n + p.matched, 0)).toBe(2_600);
  }, 60_000);
});

describe('collection membership pages', () => {
  it('adds works after the last member, skipping members, with events and documents', async () => {
    const collection = await createCollection(
      t.db,
      { slug: 'bulk-members', title: 'Bulk members', visibility: 'public', published: true },
      actor,
    );
    const ids = await seedWorks(5, 'Member view');
    const [existing] = await seedWorks(1);
    if (existing === undefined) throw new Error('no work');
    await addCollectionWork(t.db, collection.id, existing, undefined, actor);
    await addCollectionWork(t.db, collection.id, ids[2] ?? '', undefined, actor);
    await runAll(publish({ workIds: ids }));
    const before = await lastOutboxId();

    const pages = await runAll((after) =>
      addCollectionMembersPage(t.db, {
        collectionId: collection.id,
        selection: { workIds: [...ids, MISSING] },
        after,
        actor,
        limit: 4,
      }),
    );
    expect(pages.map((p) => [p.matched, p.changed, p.missing])).toEqual([
      [3, 2, [MISSING]],
      [2, 2, []],
    ]);
    const members = await t.db
      .select({ workId: collectionWorks.workId, position: collectionWorks.position })
      .from(collectionWorks)
      .where(eq(collectionWorks.collectionId, collection.id))
      .orderBy(collectionWorks.position);
    expect(members).toEqual([
      { workId: existing, position: 1 },
      { workId: ids[2], position: 2 },
      { workId: ids[0], position: 3 },
      { workId: ids[1], position: 4 },
      { workId: ids[3], position: 5 },
      { workId: ids[4], position: 6 },
    ]);
    const added = await events(before, 'collection.changed');
    expect(added.map((e) => e.payload)).toEqual(
      [ids[0], ids[1], ids[3], ids[4]].map((workId) => ({
        id: collection.id,
        version: collection.version,
        change: 'member-added',
        actor: 'curator',
        workId,
      })),
    );
    // The documents list the collection now.
    const listed = await searchWorks(t.db, { limit: 10, filters: { collection: [collection.id] } });
    expect(listed.total).toBe(5);

    const removedBefore = await lastOutboxId();
    const removed = await runAll((after) =>
      removeCollectionMembersPage(t.db, {
        collectionId: collection.id,
        selection: { workIds: ids },
        after,
        actor,
      }),
    );
    expect(removed).toEqual([{ matched: 5, changed: 5, missing: [] }]);
    expect(
      (await events(removedBefore, 'collection.changed')).map(
        (e) => (e.payload as { change: string }).change,
      ),
    ).toEqual(Array.from({ length: 5 }, () => 'member-removed'));
    expect(
      (await searchWorks(t.db, { limit: 10, filters: { collection: [collection.id] } })).total,
    ).toBe(0);
    // Removing again is a no-op; the work that was a member before stays.
    expect(
      await removeCollectionMembersPage(t.db, {
        collectionId: collection.id,
        selection: { workIds: ids },
        actor,
      }),
    ).toEqual({ matched: 5, changed: 0, missing: [] });
    const left = await t.db
      .select({ workId: collectionWorks.workId })
      .from(collectionWorks)
      .where(eq(collectionWorks.collectionId, collection.id));
    expect(left).toEqual([{ workId: existing }]);
  });

  it("adds a batch's 1,200 works in pages, and replays as a no-op", async () => {
    const collection = await createCollection(t.db, { slug: 'bulk-batch', title: 'Batch' }, actor);
    const updated = await updateCollection(t.db, collection.id, 1, { title: 'Batch!' }, actor);
    const ids = await seedWorks(1_200);
    const batchId = await batchOf(ids);
    const before = await lastOutboxId();
    const add = (after: string | undefined) =>
      addCollectionMembersPage(t.db, {
        collectionId: collection.id,
        selection: { batchId },
        after,
        actor,
      });
    expect((await runAll(add)).map((p) => p.changed)).toEqual([500, 500, 200]);
    const [stats] = rowsOf<{ n: number; first: number; last: number; distinct: number }>(
      await t.db.execute(sql`
        select count(*)::int as n, min(position) as first, max(position) as last,
          count(distinct position)::int as distinct
        from collection_works where collection_id = ${collection.id}::uuid`),
    );
    expect(stats).toEqual({ n: 1_200, first: 1, last: 1_200, distinct: 1_200 });
    const [first] = await t.db
      .select({ workId: collectionWorks.workId })
      .from(collectionWorks)
      .where(and(eq(collectionWorks.collectionId, collection.id), eq(collectionWorks.position, 1)));
    expect(first?.workId).toBe(ids[0]);
    const added = await events(before, 'collection.changed');
    expect(added).toHaveLength(1_200);
    expect(added.every((e) => e.aggregateVersion === updated.version)).toBe(true);
    expect((await runAll(add)).map((p) => p.changed)).toEqual([0, 0, 0]);
    await expect(
      addCollectionMembersPage(t.db, {
        collectionId: MISSING,
        selection: { batchId },
        actor,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  }, 60_000);

  it('rebuilds nothing and records nothing for a page with nothing to change', async () => {
    const before = await lastOutboxId();
    const [doc] = rowsOf<{ n: number }>(
      await t.db.execute(sql`select count(*)::int as n from ${workDocuments}`),
    );
    expect(
      await setWorksPublishedPage(t.db, {
        selection: { workIds: [MISSING] },
        actor,
        published: true,
      }),
    ).toEqual({ matched: 0, changed: 0, missing: [MISSING] });
    expect(await lastOutboxId()).toBe(before);
    const [after] = rowsOf<{ n: number }>(
      await t.db.execute(sql`select count(*)::int as n from ${workDocuments}`),
    );
    expect(after?.n).toBe(doc?.n);
    expect(await t.db.select({ id: works.id }).from(works).where(eq(works.id, MISSING))).toEqual(
      [],
    );
  });
});

describe('runBulkPages', () => {
  const pages: BulkPage[] = [
    { matched: 2, changed: 1, missing: ['m'], next: 'a' },
    { matched: 2, changed: 2, missing: [], next: 'b' },
    { matched: 1, changed: 0, missing: [] },
  ];
  const pageAt = (index: number): Promise<BulkPage> => {
    const page = pages[index];
    if (page === undefined) throw new Error(`no page ${String(index)}`);
    return Promise.resolve(page);
  };

  it('runs pages to the end within the budget', async () => {
    const seen: (string | undefined)[] = [];
    const outcome = await runBulkPages(
      (after) => {
        seen.push(after);
        return pageAt(seen.length - 1);
      },
      { budgetMs: 10_000 },
    );
    expect(seen).toEqual([undefined, 'a', 'b']);
    expect(outcome).toEqual({ matched: 5, changed: 3, missing: ['m'] });
  });

  it('stops after the page that spends the budget and returns where to resume', async () => {
    let clock = 0;
    const seen: (string | undefined)[] = [];
    const outcome = await runBulkPages(
      (after) => {
        seen.push(after);
        clock += 600;
        return pageAt(seen.length - 1);
      },
      { after: 'start', budgetMs: 1_000, now: () => clock },
    );
    expect(seen).toEqual(['start', 'a']);
    expect(outcome).toEqual({ matched: 4, changed: 3, missing: ['m'], next: 'b' });
  });
});
