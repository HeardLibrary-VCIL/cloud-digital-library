import type { ModsRecord } from '@cdl/domain';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  ConflictError,
  createCollection,
  createWork,
  deleteWork,
  getWork,
  listWorkRevisions,
  listWorks,
  NotFoundError,
  outbox,
  PreconditionFailedError,
  rowsOf,
  updateCollection,
  updateWork,
  workDocuments,
  workFacets,
  workRevisions,
  works,
  type Executor,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'cataloger' };

const PHOTOGRAPH: ModsRecord = {
  titleInfo: [
    { nonSort: 'The', title: 'Flatirons from Chautauqua', subTitle: 'Boulder, Colorado' },
    { type: 'alternative', title: 'Chautauqua meadow' },
  ],
  name: [
    { type: 'personal', namePart: 'Example, Jane Q., 1850-1920', role: ['pht'] },
    { type: 'corporate', namePart: 'Example Photo Company' },
  ],
  typeOfResource: ['still image'],
  genre: [{ value: 'photographs', authority: 'aat' }],
  originInfo: { dateCreated: '1898~', dateIssued: '1901/1903', place: ['Boulder (Colo.)'] },
  language: ['eng', 'spa', 'eng'],
  abstract: ['View west across the meadow toward the Flatirons.'],
  note: [{ value: 'Synthetic record for tests.' }],
  subject: [
    { kind: 'topic', value: 'Mountains' },
    { kind: 'geographic', value: 'Flatirons (Colo.)' },
    { kind: 'topic', value: 'Mountains' },
  ],
};

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

async function outboxFor(db: Executor, id: string) {
  return db
    .select({
      eventType: outbox.eventType,
      aggregate: outbox.aggregate,
      aggregateVersion: outbox.aggregateVersion,
      payload: outbox.payload,
    })
    .from(outbox)
    .where(eq(outbox.aggregateId, id))
    .orderBy(asc(outbox.id));
}

async function documentOf(id: string) {
  const [doc] = await t.db.select().from(workDocuments).where(eq(workDocuments.workId, id));
  return doc;
}

async function revisionsOf(id: string) {
  return t.db
    .select({ version: workRevisions.version, snapshot: workRevisions.snapshot })
    .from(workRevisions)
    .where(eq(workRevisions.workId, id))
    .orderBy(asc(workRevisions.version));
}

async function matches(id: string, query: string): Promise<boolean> {
  const result = await t.db.execute(
    sql`select search @@ websearch_to_tsquery('english', ${query}) as hit from work_documents where work_id = ${id}::uuid`,
  );
  return rowsOf<{ hit: boolean }>(result)[0]?.hit ?? false;
}

describe('createWork', () => {
  it('writes the row, revision 1, the document and a work.changed event in one go', async () => {
    const work = await createWork(t.db, { accessionNumber: 'w-create', mods: PHOTOGRAPH }, actor);
    expect(work).toMatchObject({
      accessionNumber: 'w-create',
      version: 1,
      visibility: 'private',
      published: false,
      profileVersion: '0.1.0',
      yearStart: 1898,
      yearEnd: 1903,
      createdBy: 'cataloger',
      updatedBy: 'cataloger',
    });

    const revisions = await revisionsOf(work.id);
    expect(revisions).toEqual([
      {
        version: 1,
        snapshot: expect.objectContaining({
          id: work.id,
          accessionNumber: 'w-create',
          version: 1,
          mods: PHOTOGRAPH,
          createdAt: work.createdAt.toISOString(),
        }) as unknown,
      },
    ]);

    const doc = await documentOf(work.id);
    expect(doc).toMatchObject({
      // Keys (case-folded) with the record's spellings beside them; the place apart (ADR 0054).
      facetSubjects: ['mountains'],
      facetSubjectLabels: ['Mountains'],
      facetPlaces: ['flatirons (colo.)'],
      facetPlaceLabels: ['Flatirons (Colo.)'],
      facetNames: ['example photo company', 'example, jane q., 1850-1920'],
      facetNameLabels: ['Example Photo Company', 'Example, Jane Q., 1850-1920'],
      facetGenres: ['photographs'],
      facetGenreLabels: ['photographs'],
      facetTypes: ['Image'],
      facetLanguages: ['eng', 'spa'],
      facetCollections: [],
      yearStart: 1898,
      yearEnd: 1903,
      isPublic: false,
    });
    expect(doc?.doc).toMatchObject({
      id: work.id,
      accessionNumber: 'w-create',
      title: 'The Flatirons from Chautauqua: Boulder, Colorado',
      collections: [],
      mods: PHOTOGRAPH,
      version: 1,
    });

    expect(await outboxFor(t.db, work.id)).toEqual([
      {
        eventType: 'work.changed',
        aggregate: 'work',
        aggregateVersion: 1,
        payload: { id: work.id, version: 1, change: 'created', actor: 'cataloger' },
      },
    ]);
  });

  it('indexes titles, names, subjects and descriptions for full-text search', async () => {
    const work = await createWork(t.db, { accessionNumber: 'w-search', mods: PHOTOGRAPH }, actor);
    for (const query of ['flatirons', 'chautauqua meadow', 'mountain', 'photograph', 'w-search']) {
      expect(await matches(work.id, query), query).toBe(true);
    }
    expect(await matches(work.id, 'glacier')).toBe(false);
    const ranked = await t.db.execute(
      sql`select ts_rank(search, to_tsquery('english', 'flatirons')) > ts_rank(search, to_tsquery('english', 'meadow')) as title_wins from work_documents where work_id = ${work.id}::uuid`,
    );
    expect(rowsOf<{ title_wins: boolean }>(ranked)[0]?.title_wins).toBe(true);
  });

  it('rejects a duplicate accession number and writes nothing', async () => {
    await createWork(t.db, { accessionNumber: 'w-dup', mods: PHOTOGRAPH }, actor);
    const before = await t.db.select({ id: outbox.id }).from(outbox);
    await expect(
      createWork(t.db, { accessionNumber: 'w-dup', mods: PHOTOGRAPH }, actor),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await t.db.select({ id: outbox.id }).from(outbox)).toHaveLength(before.length);
    expect(await t.db.select().from(works).where(eq(works.accessionNumber, 'w-dup'))).toHaveLength(
      1,
    );
  });

  it('stores null years for records without dates', async () => {
    const work = await createWork(
      t.db,
      { accessionNumber: 'w-undated', mods: { titleInfo: [{ title: 'Undated' }] } },
      actor,
    );
    expect(work).toMatchObject({ yearStart: null, yearEnd: null });
    expect(await documentOf(work.id)).toMatchObject({ yearStart: null, yearEnd: null });
  });
});

describe('updateWork', () => {
  it('bumps the version and records revision, document and event', async () => {
    const created = await createWork(
      t.db,
      { accessionNumber: 'w-update', mods: PHOTOGRAPH },
      actor,
    );
    const mods: ModsRecord = {
      titleInfo: [{ title: 'Renamed' }],
      originInfo: { dateIssued: '1950' },
    };
    const updated = await updateWork(
      t.db,
      created.id,
      1,
      { mods, visibility: 'public', behavior: 'paged' },
      { username: 'editor' },
    );
    expect(updated).toMatchObject({
      version: 2,
      visibility: 'public',
      behavior: 'paged',
      mods,
      yearStart: 1950,
      yearEnd: 1950,
      createdBy: 'cataloger',
      updatedBy: 'editor',
    });
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
    expect((await revisionsOf(created.id)).map((r) => r.version)).toEqual([1, 2]);
    expect((await documentOf(created.id))?.doc).toMatchObject({ title: 'Renamed', version: 2 });
    expect(await matches(created.id, 'flatirons')).toBe(false);
    expect((await outboxFor(t.db, created.id)).map((e) => e.payload)).toEqual([
      { id: created.id, version: 1, change: 'created', actor: 'cataloger' },
      {
        id: created.id,
        version: 2,
        change: 'updated',
        actor: 'editor',
        fields: ['behavior', 'mods', 'visibility'],
      },
    ]);
  });

  it('keeps unspecified fields and clears behavior with null', async () => {
    const created = await createWork(
      t.db,
      { accessionNumber: 'w-partial', mods: PHOTOGRAPH, behavior: 'individuals' },
      actor,
    );
    const updated = await updateWork(t.db, created.id, 1, { behavior: null }, actor);
    expect(updated).toMatchObject({ behavior: null, mods: PHOTOGRAPH, yearStart: 1898 });
  });

  it('fails with the current version on a stale version and changes nothing', async () => {
    const created = await createWork(t.db, { accessionNumber: 'w-stale', mods: PHOTOGRAPH }, actor);
    await updateWork(t.db, created.id, 1, { visibility: 'institution' }, actor);
    const error: unknown = await updateWork(t.db, created.id, 1, { visibility: 'public' }, actor)
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PreconditionFailedError);
    expect(error).toMatchObject({ expectedVersion: 1, currentVersion: 2 });
    expect(await getWork(t.db, created.id)).toMatchObject({
      version: 2,
      visibility: 'institution',
    });
    expect(await revisionsOf(created.id)).toHaveLength(2);
  });

  it('reports a missing work as not found', async () => {
    await expect(
      updateWork(t.db, '01890000-0000-7000-8000-000000000000', 1, { visibility: 'public' }, actor),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rolls everything back when the new accession number is taken', async () => {
    await createWork(t.db, { accessionNumber: 'w-taken', mods: PHOTOGRAPH }, actor);
    const work = await createWork(t.db, { accessionNumber: 'w-mine', mods: PHOTOGRAPH }, actor);
    await expect(
      updateWork(t.db, work.id, 1, { accessionNumber: 'w-taken' }, actor),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await getWork(t.db, work.id)).toMatchObject({ version: 1, accessionNumber: 'w-mine' });
    expect(await outboxFor(t.db, work.id)).toHaveLength(1);
  });
});

describe('deleteWork', () => {
  it('needs the current version, then removes the work and its document', async () => {
    const work = await createWork(t.db, { accessionNumber: 'w-delete', mods: PHOTOGRAPH }, actor);
    await updateWork(t.db, work.id, 1, { visibility: 'public' }, actor);
    await expect(deleteWork(t.db, work.id, 1, actor)).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    await deleteWork(t.db, work.id, 2, { username: 'admin' });
    expect(await getWork(t.db, work.id)).toBeUndefined();
    expect(await documentOf(work.id)).toBeUndefined();
    expect(await revisionsOf(work.id)).toEqual([]);
    expect((await outboxFor(t.db, work.id)).at(-1)?.payload).toEqual({
      id: work.id,
      version: 2,
      change: 'deleted',
      actor: 'admin',
    });
    await expect(deleteWork(t.db, work.id, 2, actor)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('reads', () => {
  it('lists works in id order with keyset pages and display titles', async () => {
    const fresh = await createTestDatabase();
    try {
      const titles = new Map<string, string>();
      for (const n of [1, 2, 3, 4, 5]) {
        const work = await createWork(
          fresh.db,
          { accessionNumber: `w-list-${n}`, mods: { titleInfo: [{ title: `Work ${n}` }] } },
          actor,
        );
        titles.set(work.id, `Work ${n}`);
      }
      // UUIDv7 ids sort by creation time to the millisecond; within one, by their random bits.
      const ids = [...titles.keys()].sort();
      const first = await listWorks(fresh.db, { limit: 2 });
      expect(first.items.map((w) => w.id)).toEqual(ids.slice(0, 2));
      expect(first.items.map((w) => w.title)).toEqual(ids.slice(0, 2).map((id) => titles.get(id)));
      expect(first.hasMore).toBe(true);
      const last = await listWorks(fresh.db, { after: ids[3], limit: 2 });
      expect(last.items.map((w) => w.id)).toEqual([ids[4]]);
      expect(last.hasMore).toBe(false);
      expect(last.items[0]).toMatchObject({
        title: titles.get(ids[4] ?? ''),
        workType: 'image',
        visibility: 'private',
        published: false,
        version: 1,
      });
    } finally {
      await fresh.close();
    }
  });

  it('lists revisions newest first with keyset pages', async () => {
    const work = await createWork(t.db, { accessionNumber: 'w-revs', mods: PHOTOGRAPH }, actor);
    for (const version of [1, 2, 3]) {
      await updateWork(t.db, work.id, version, { visibility: 'public' }, actor);
    }
    const first = await listWorkRevisions(t.db, work.id, { limit: 3 });
    expect(first.items.map((r) => r.version)).toEqual([4, 3, 2]);
    expect(first.hasMore).toBe(true);
    const rest = await listWorkRevisions(t.db, work.id, { before: 2, limit: 3 });
    expect(rest.items.map((r) => r.version)).toEqual([1]);
    expect(rest.hasMore).toBe(false);
    await expect(
      listWorkRevisions(t.db, '01890000-0000-7000-8000-000000000000', { limit: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('work documents and collections', () => {
  it('list only published public collections and mark only published public works public', async () => {
    const work = await createWork(
      t.db,
      { accessionNumber: 'w-colls', mods: PHOTOGRAPH, visibility: 'public' },
      actor,
    );
    const shown = await createCollection(
      t.db,
      { slug: 'w-shown', title: 'Shown', published: true, visibility: 'public' },
      actor,
    );
    const hidden = await createCollection(t.db, { slug: 'w-hidden', title: 'Hidden' }, actor);
    await addCollectionWork(t.db, shown.id, work.id, undefined, actor);
    await addCollectionWork(t.db, hidden.id, work.id, undefined, actor);
    const doc = await documentOf(work.id);
    expect(doc?.facetCollections).toEqual([shown.id]);
    expect(doc?.doc['collections']).toEqual([{ id: shown.id, slug: 'w-shown', title: 'Shown' }]);
    expect(doc?.isPublic).toBe(false);
    expect(await matches(work.id, 'shown')).toBe(true);
    expect(await matches(work.id, 'hidden')).toBe(false);

    // Publishing the work is S6+ (POST /works/{id}:publish); simulate it to check is_public.
    await t.db.update(works).set({ published: true }).where(eq(works.id, work.id));
    await t.db.execute(sql`select rebuild_work_document(${work.id}::uuid)`);
    expect((await documentOf(work.id))?.isPublic).toBe(true);

    // Publishing a small collection rebuilds its members' documents in the transaction.
    await updateCollection(t.db, hidden.id, 1, { published: true, visibility: 'public' }, actor);
    expect((await documentOf(work.id))?.facetCollections.sort()).toEqual(
      [shown.id, hidden.id].sort(),
    );
  });
});

describe('staff facets', () => {
  it('count matches by visibility, publication, collection, genre and decade, and filter by each', async () => {
    const fresh = await createTestDatabase();
    try {
      const work = async (
        accessionNumber: string,
        mods: ModsRecord,
        visibility: 'public' | 'institution' | 'private',
      ) => createWork(fresh.db, { accessionNumber, mods, visibility }, actor);
      const peaks = await work(
        'f-peaks',
        {
          titleInfo: [{ title: 'Pikes Peak' }],
          genre: [{ value: 'photographs' }],
          originInfo: { dateCreated: '1898' },
        },
        'public',
      );
      const map = await work(
        'f-map',
        {
          titleInfo: [{ title: 'Map of the peaks' }],
          genre: [{ value: 'photographs' }, { value: 'maps' }],
          originInfo: { dateCreated: '1899/1905' },
        },
        'institution',
      );
      await work('f-bare', { titleInfo: [{ title: 'Untitled draft' }] }, 'private');
      // Spans more than ten decades: in the list, not in the decade facet.
      await work(
        'f-atlas',
        { titleInfo: [{ title: 'Atlas' }], originInfo: { dateCreated: '1500/1900' } },
        'private',
      );
      await updateWork(fresh.db, peaks.id, 1, { published: true }, actor);
      // Staff facets name collections of any visibility.
      const west = await createCollection(fresh.db, { slug: 'west', title: 'West' }, actor);
      const maps = await createCollection(fresh.db, { slug: 'maps', title: 'Maps' }, actor);
      await addCollectionWork(fresh.db, west.id, peaks.id, undefined, actor);
      await addCollectionWork(fresh.db, west.id, map.id, undefined, actor);
      await addCollectionWork(fresh.db, maps.id, map.id, undefined, actor);

      expect(await workFacets(fresh.db, {})).toEqual({
        total: 4,
        facets: {
          visibility: [
            { value: 'public', label: 'Public', count: 1 },
            { value: 'institution', label: 'Institution', count: 1 },
            { value: 'private', label: 'Private', count: 2 },
          ],
          published: [
            { value: 'true', label: 'Published', count: 1 },
            { value: 'false', label: 'Not published', count: 3 },
          ],
          collection: [
            { value: west.id, label: 'West', count: 2 },
            { value: maps.id, label: 'Maps', count: 1 },
          ],
          genre: [
            { value: 'photographs', label: 'photographs', count: 2 },
            { value: 'maps', label: 'maps', count: 1 },
          ],
          year: [
            { value: '1890-1899', label: '1890s', count: 2 },
            { value: '1900-1909', label: '1900s', count: 1 },
          ],
        },
      });

      const ids = async (filters: Parameters<typeof listWorks>[1]) =>
        (await listWorks(fresh.db, filters)).items.map((w) => w.accessionNumber).sort();
      expect(await ids({ limit: 10, collectionIds: [west.id, maps.id] })).toEqual(['f-map']);
      expect(await ids({ limit: 10, genres: ['photographs'] })).toEqual(['f-map', 'f-peaks']);
      expect(await ids({ limit: 10, genres: ['photographs', 'maps'] })).toEqual(['f-map']);
      expect(await ids({ limit: 10, visibility: 'private' })).toEqual(['f-atlas', 'f-bare']);
      expect(await ids({ limit: 10, published: false })).toEqual(['f-atlas', 'f-bare', 'f-map']);
      expect(await ids({ limit: 10, year: { from: 1900, to: 1909 } })).toEqual([
        'f-atlas',
        'f-map',
      ]);

      // Drill-down: the filters narrow every facet, fixed values keep their zero counts.
      const narrowed = await workFacets(fresh.db, { collectionIds: [west.id], q: 'peaks' });
      expect(narrowed.total).toBe(2);
      expect(narrowed.facets.visibility.map((v) => v.count)).toEqual([1, 1, 0]);
      expect(narrowed.facets.collection.map((v) => [v.label, v.count])).toEqual([
        ['West', 2],
        ['Maps', 1],
      ]);
      const none = await workFacets(fresh.db, { genres: ['nothing'] });
      expect(none.total).toBe(0);
      expect(none.facets.published.map((v) => v.count)).toEqual([0, 0]);
      expect([none.facets.collection, none.facets.genre, none.facets.year]).toEqual([[], [], []]);
    } finally {
      await fresh.close();
    }
  });
});
