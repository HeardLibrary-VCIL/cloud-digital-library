import type { ModsRecord } from '@cdl/domain';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  createCollection,
  createWork,
  fileSets,
  InvalidReferenceError,
  listWorkCollections,
  listWorkFileSets,
  listWorks,
  NotFoundError,
  outbox,
  PreconditionFailedError,
  reorderFileSets,
  updateWork,
  workRevisions,
  type FileSetRole,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'cataloger' };
const MISSING = '0199c5a4-0000-7000-8000-000000000000';

function record(title: string, extra: Partial<ModsRecord> = {}): ModsRecord {
  return { titleInfo: [{ title }], ...extra };
}

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

async function addFileSets(workId: string, role: FileSetRole, labels: string[]) {
  const rows = await t.db
    .insert(fileSets)
    .values(
      labels.map((label, index) => ({
        workId,
        role,
        rank: index + 1,
        accessionNumber: `${workId}-${role}-${label}`,
        label,
      })),
    )
    .returning();
  return rows.map((row) => row.id);
}

describe('listWorks filters', () => {
  it('finds works by keyword in the search document or by accession-number prefix', async () => {
    const fresh = await createTestDatabase();
    try {
      const mountains = await createWork(
        fresh.db,
        {
          accessionNumber: 'PH-0001',
          mods: record('Flatirons from Chautauqua', {
            subject: [{ kind: 'topic', value: 'Mountains' }],
          }),
        },
        actor,
      );
      const letter = await createWork(
        fresh.db,
        { accessionNumber: 'MS-100_a', mods: record('Letter to a friend') },
        actor,
      );
      await createWork(fresh.db, { accessionNumber: 'MS-1000', mods: record('Diary') }, actor);

      const ids = async (q: string) =>
        (await listWorks(fresh.db, { limit: 10, q })).items.map((w) => w.id);
      expect(await ids('mountain')).toEqual([mountains.id]);
      expect(await ids('chautauqua')).toEqual([mountains.id]);
      expect(await ids('chaütauqua')).toEqual([mountains.id]);
      expect(await ids('flatirons chautauqua')).toEqual([mountains.id]);
      expect(await ids('ph-00')).toEqual([mountains.id]);
      expect(await ids('MS-100_')).toEqual([letter.id]);
      // `_` and `%` are literal in the prefix, not wildcards.
      expect(await ids('M_-100_')).toEqual([]);
      expect(await ids('M%-100_')).toEqual([]);
      expect(await ids('"to a friend"')).toEqual([letter.id]);
      expect(await ids('nothing-like-this')).toEqual([]);
      expect(await ids('   ')).toHaveLength(3);
    } finally {
      await fresh.close();
    }
  });

  it('lists the members of one collection, keyset-paginated', async () => {
    const fresh = await createTestDatabase();
    try {
      const collection = await createCollection(fresh.db, { slug: 'f', title: 'F' }, actor);
      const members: string[] = [];
      for (const n of [1, 2, 3]) {
        const work = await createWork(
          fresh.db,
          { accessionNumber: `F-${n}`, mods: record(`Member ${n}`) },
          actor,
        );
        await addCollectionWork(fresh.db, collection.id, work.id, undefined, actor);
        members.push(work.id);
      }
      await createWork(fresh.db, { accessionNumber: 'F-out', mods: record('Outside') }, actor);

      const first = await listWorks(fresh.db, { limit: 2, collectionId: collection.id });
      expect(first.items.map((w) => w.id)).toEqual(members.slice(0, 2));
      expect(first.hasMore).toBe(true);
      const second = await listWorks(fresh.db, {
        limit: 2,
        collectionId: collection.id,
        after: members[1],
      });
      expect(second).toMatchObject({ items: [{ id: members[2] }], hasMore: false });
      expect(
        (await listWorks(fresh.db, { limit: 10, collectionId: collection.id, q: 'member 3' }))
          .items,
      ).toMatchObject([{ id: members[2] }]);
    } finally {
      await fresh.close();
    }
  });
});

describe('file sets of a work', () => {
  it('lists access files before preservation files, each by rank', async () => {
    const work = await createWork(t.db, { accessionNumber: 'FS-list', mods: record('L') }, actor);
    const preservation = await addFileSets(work.id, 'P', ['p1']);
    const access = await addFileSets(work.id, 'A', ['a1', 'a2']);
    expect((await listWorkFileSets(t.db, work.id)).map((f) => f.id)).toEqual([
      ...access,
      ...preservation,
    ]);
    await expect(listWorkFileSets(t.db, MISSING)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('reorders one role as a work write: version, revision, document and outbox event', async () => {
    const work = await createWork(t.db, { accessionNumber: 'FS-order', mods: record('O') }, actor);
    const [a, b, c] = await addFileSets(work.id, 'A', ['a', 'b', 'c']);
    const [p] = await addFileSets(work.id, 'P', ['p']);
    if (!a || !b || !c || !p) throw new Error('fixture');

    const result = await reorderFileSets(t.db, work.id, 1, 'A', [c, a, b], {
      username: 'editor',
    });
    expect(result.work).toMatchObject({ version: 2, updatedBy: 'editor' });
    expect(result.fileSets.map((f) => [f.id, f.role, f.rank])).toEqual([
      [c, 'A', 1],
      [a, 'A', 2],
      [b, 'A', 3],
      [p, 'P', 1],
    ]);
    const revisions = await t.db
      .select({ version: workRevisions.version, createdBy: workRevisions.createdBy })
      .from(workRevisions)
      .where(eq(workRevisions.workId, work.id))
      .orderBy(asc(workRevisions.version));
    expect(revisions).toEqual([
      { version: 1, createdBy: 'cataloger' },
      { version: 2, createdBy: 'editor' },
    ]);
    const events = await t.db
      .select({ version: outbox.aggregateVersion, payload: outbox.payload })
      .from(outbox)
      .where(eq(outbox.aggregateId, work.id))
      .orderBy(asc(outbox.id));
    expect(events.map((e) => [e.version, (e.payload as { change: string }).change])).toEqual([
      [1, 'created'],
      [2, 'updated'],
    ]);
  });

  it('refuses a stale version, a missing work and an order that is not a permutation', async () => {
    const work = await createWork(t.db, { accessionNumber: 'FS-bad', mods: record('B') }, actor);
    const [a, b] = await addFileSets(work.id, 'A', ['a', 'b']);
    const [p] = await addFileSets(work.id, 'P', ['p']);
    if (!a || !b || !p) throw new Error('fixture');
    await updateWork(t.db, work.id, 1, { visibility: 'public' }, actor);

    await expect(reorderFileSets(t.db, work.id, 1, 'A', [b, a], actor)).rejects.toMatchObject({
      name: 'PreconditionFailedError',
      currentVersion: 2,
    });
    await expect(reorderFileSets(t.db, MISSING, 1, 'A', [], actor)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    for (const order of [[a], [a, a], [a, b, p], [b, MISSING], [a, p]]) {
      await expect(reorderFileSets(t.db, work.id, 2, 'A', order, actor)).rejects.toBeInstanceOf(
        InvalidReferenceError,
      );
    }
    // Nothing changed: same version, same ranks.
    const unchanged = await reorderFileSets(t.db, work.id, 2, 'A', [a, b], actor);
    expect(unchanged.work.version).toBe(3);
    expect(unchanged.fileSets.map((f) => f.id)).toEqual([a, b, p]);
    await expect(reorderFileSets(t.db, work.id, 2, 'A', [a, b], actor)).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
  });

  it('accepts an empty order for a role without file sets', async () => {
    const work = await createWork(t.db, { accessionNumber: 'FS-none', mods: record('N') }, actor);
    const result = await reorderFileSets(t.db, work.id, 1, 'P', [], actor);
    expect(result).toMatchObject({ work: { version: 2 }, fileSets: [] });
  });
});

describe('collections of a work', () => {
  it('lists them by title with the position of the work', async () => {
    const work = await createWork(t.db, { accessionNumber: 'WC-1', mods: record('W') }, actor);
    const zebra = await createCollection(t.db, { slug: 'wc-z', title: 'Zebra' }, actor);
    const apple = await createCollection(t.db, { slug: 'wc-a', title: 'Apple' }, actor);
    await addCollectionWork(t.db, zebra.id, work.id, 5, actor);
    await addCollectionWork(t.db, apple.id, work.id, undefined, actor);
    expect(await listWorkCollections(t.db, work.id)).toEqual([
      { id: apple.id, slug: 'wc-a', title: 'Apple', position: 1 },
      { id: zebra.id, slug: 'wc-z', title: 'Zebra', position: 5 },
    ]);
    await expect(listWorkCollections(t.db, MISSING)).rejects.toBeInstanceOf(NotFoundError);
  });
});
