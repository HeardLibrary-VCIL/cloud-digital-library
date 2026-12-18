import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  collectionWorks,
  ConflictError,
  createCollection,
  createWork,
  deleteCollection,
  fileSets,
  getCollection,
  getWork,
  InvalidReferenceError,
  listCollections,
  NotFoundError,
  outbox,
  PreconditionFailedError,
  removeCollectionWork,
  updateCollection,
  workDocuments,
  type CollectionChangedEvent,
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

async function eventsFor(id: string) {
  const rows = await t.db
    .select({ payload: outbox.payload, eventType: outbox.eventType })
    .from(outbox)
    .where(eq(outbox.aggregateId, id))
    .orderBy(asc(outbox.id));
  return rows.map((row) => ({
    eventType: row.eventType,
    ...(row.payload as Partial<CollectionChangedEvent>),
  }));
}

async function work(accessionNumber: string) {
  return createWork(
    t.db,
    { accessionNumber, mods: { titleInfo: [{ title: accessionNumber }] } },
    actor,
  );
}

describe('collection writes', () => {
  it('creates, updates and deletes with version guards and outbox events', async () => {
    const created = await createCollection(
      t.db,
      { slug: 'c-life', title: 'Life cycle', description: 'First' },
      actor,
    );
    expect(created).toMatchObject({
      slug: 'c-life',
      title: 'Life cycle',
      description: 'First',
      published: false,
      visibility: 'private',
      featured: false,
      version: 1,
      createdBy: 'curator',
    });

    const updated = await updateCollection(
      t.db,
      created.id,
      1,
      { title: 'Renamed', description: null, featured: true },
      { username: 'editor' },
    );
    expect(updated).toMatchObject({
      title: 'Renamed',
      description: null,
      featured: true,
      version: 2,
      updatedBy: 'editor',
    });
    await expect(
      updateCollection(t.db, created.id, 1, { title: 'x' }, actor),
    ).rejects.toMatchObject({
      name: 'PreconditionFailedError',
      currentVersion: 2,
    });
    await expect(deleteCollection(t.db, created.id, 1, actor)).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    await deleteCollection(t.db, created.id, 2, actor);
    expect(await getCollection(t.db, created.id)).toBeUndefined();
    await expect(deleteCollection(t.db, created.id, 2, actor)).rejects.toBeInstanceOf(
      NotFoundError,
    );

    expect((await eventsFor(created.id)).map((e) => [e.change, e.version])).toEqual([
      ['created', 1],
      ['updated', 2],
      ['deleted', 2],
    ]);
  });

  it('rejects duplicate slugs on create and update', async () => {
    await createCollection(t.db, { slug: 'c-taken', title: 'Taken' }, actor);
    const other = await createCollection(t.db, { slug: 'c-other', title: 'Other' }, actor);
    await expect(
      createCollection(t.db, { slug: 'c-taken', title: 'Again' }, actor),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      updateCollection(t.db, other.id, 1, { slug: 'c-taken' }, actor),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await getCollection(t.db, other.id)).toMatchObject({ slug: 'c-other', version: 1 });
  });

  it('rejects a representative work that does not exist', async () => {
    await expect(
      createCollection(t.db, { slug: 'c-rep', title: 'Rep', representativeWorkId: MISSING }, actor),
    ).rejects.toBeInstanceOf(InvalidReferenceError);
    const collection = await createCollection(t.db, { slug: 'c-rep', title: 'Rep' }, actor);
    await expect(
      updateCollection(t.db, collection.id, 1, { representativeWorkId: MISSING }, actor),
    ).rejects.toBeInstanceOf(InvalidReferenceError);
    const member = await work('c-rep-work');
    expect(
      await updateCollection(t.db, collection.id, 1, { representativeWorkId: member.id }, actor),
    ).toMatchObject({ representativeWorkId: member.id, version: 2 });
  });

  it('lists collections in id order with keyset pages', async () => {
    const fresh = await createTestDatabase();
    try {
      const ids: string[] = [];
      for (const n of [1, 2, 3]) {
        ids.push((await createCollection(fresh.db, { slug: `l-${n}`, title: `L${n}` }, actor)).id);
      }
      ids.sort(); // UUIDv7: creation order only to the millisecond
      const first = await listCollections(fresh.db, { limit: 2 });
      expect(first.items.map((c) => c.id)).toEqual(ids.slice(0, 2));
      expect(first.hasMore).toBe(true);
      const rest = await listCollections(fresh.db, { after: ids[1], limit: 2 });
      expect(rest.items.map((c) => c.id)).toEqual([ids[2]]);
      expect(rest.hasMore).toBe(false);
      expect(first.items[0]).toMatchObject({ workCount: 0, thumbnailFileSetIds: [] });
    } finally {
      await fresh.close();
    }
  });

  it('lists member counts and thumbnails, the representative work first', async () => {
    const fresh = await createTestDatabase();
    try {
      const create = (accessionNumber: string) =>
        createWork(
          fresh.db,
          { accessionNumber, mods: { titleInfo: [{ title: accessionNumber }] } },
          actor,
        );
      const [first, second, third, bare] = [
        await create('t-1'),
        await create('t-2'),
        await create('t-3'),
        await create('t-4'),
      ];
      const images = await fresh.db
        .insert(fileSets)
        .values(
          [first, second, third].map((w) => ({
            workId: w.id,
            role: 'A' as const,
            rank: 1,
            accessionNumber: `${w.accessionNumber}-A1`,
            pyramidKey: `pyramids/${w.accessionNumber}.tif`,
          })),
        )
        .returning({ id: fileSets.id });
      const collection = await createCollection(
        fresh.db,
        { slug: 'thumbs', title: 'Thumbs', representativeWorkId: third.id },
        actor,
      );
      for (const member of [bare, first, second, third]) {
        await addCollectionWork(fresh.db, collection.id, member.id, undefined, actor);
      }
      const { items } = await listCollections(fresh.db, { limit: 10 });
      expect(items).toEqual([
        expect.objectContaining({
          id: collection.id,
          workCount: 4,
          thumbnailFileSetIds: [images[2]?.id, images[0]?.id],
        }),
      ]);
    } finally {
      await fresh.close();
    }
  });
});

describe('membership', () => {
  it('appends, moves and removes members, rebuilding only the member document', async () => {
    const collection = await createCollection(
      t.db,
      { slug: 'c-members', title: 'Members', published: true, visibility: 'public' },
      actor,
    );
    const a = await work('c-m-a');
    const b = await work('c-m-b');

    const first = await addCollectionWork(t.db, collection.id, a.id, undefined, actor);
    const second = await addCollectionWork(t.db, collection.id, b.id, undefined, actor);
    expect([first.created, first.membership.position]).toEqual([true, 1]);
    expect([second.created, second.membership.position]).toEqual([true, 2]);
    const again = await addCollectionWork(t.db, collection.id, a.id, undefined, actor);
    expect([again.created, again.membership.position]).toEqual([false, 1]);
    const moved = await addCollectionWork(t.db, collection.id, a.id, 5, actor);
    expect([moved.created, moved.membership.position]).toEqual([false, 5]);

    const [doc] = await t.db.select().from(workDocuments).where(eq(workDocuments.workId, a.id));
    expect(doc?.facetCollections).toEqual([collection.id]);

    await removeCollectionWork(t.db, collection.id, a.id, actor);
    const [after] = await t.db.select().from(workDocuments).where(eq(workDocuments.workId, a.id));
    expect(after?.facetCollections).toEqual([]);
    await expect(removeCollectionWork(t.db, collection.id, a.id, actor)).rejects.toBeInstanceOf(
      NotFoundError,
    );

    expect((await eventsFor(collection.id)).map((e) => [e.change, e.workId ?? null])).toEqual([
      ['created', null],
      ['member-added', a.id],
      ['member-added', b.id],
      ['member-moved', a.id],
      ['member-removed', a.id],
    ]);
    // Membership is not part of the collection row: its version stays put.
    expect(await getCollection(t.db, collection.id)).toMatchObject({ version: 1 });
  });

  it('404s on a missing collection or work', async () => {
    const collection = await createCollection(t.db, { slug: 'c-404', title: '404' }, actor);
    const member = await work('c-404-work');
    await expect(
      addCollectionWork(t.db, MISSING, member.id, undefined, actor),
    ).rejects.toMatchObject({ entity: 'collection' });
    await expect(
      addCollectionWork(t.db, collection.id, MISSING, undefined, actor),
    ).rejects.toMatchObject({ entity: 'work' });
  });

  it('keeps works when their collection is deleted', async () => {
    const collection = await createCollection(t.db, { slug: 'c-gone', title: 'Gone' }, actor);
    const member = await work('c-gone-work');
    await addCollectionWork(t.db, collection.id, member.id, undefined, actor);
    await deleteCollection(t.db, collection.id, 1, actor);
    expect(await getWork(t.db, member.id)).toBeDefined();
    expect(
      await t.db.select().from(collectionWorks).where(eq(collectionWorks.workId, member.id)),
    ).toEqual([]);
  });
});
