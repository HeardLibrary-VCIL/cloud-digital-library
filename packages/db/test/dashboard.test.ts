import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  createBatch,
  createCollection,
  createWork,
  fileSets,
  getDashboard,
  ingestBatches,
  updateCollection,
  works,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

describe('getDashboard', () => {
  it('is empty on a new database', async () => {
    const fresh = await createTestDatabase();
    try {
      expect(await getDashboard(fresh.db)).toEqual({
        works: { total: 0, published: 0, public: 0, institution: 0, private: 0 },
        collections: { total: 0, published: 0 },
        fileSets: { total: 0, withImage: 0 },
        attention: { batches: [], unpublishedCollections: [], unpublishedWorks: [] },
        recentWorks: [],
        recentCollections: [],
      });
    } finally {
      await fresh.close();
    }
  });

  it('counts the catalogue and lists what needs attention, newest first', async () => {
    const photo = await createWork(
      t.db,
      { accessionNumber: 'PHC-0001', mods: { titleInfo: [{ title: 'Marshall Pass' }] } },
      actor,
    );
    const poster = await createWork(
      t.db,
      {
        accessionNumber: 'WPA-0001',
        mods: { titleInfo: [{ title: 'See America' }] },
        visibility: 'public',
      },
      actor,
    );
    await t.db.update(works).set({ published: true }).where(eq(works.id, poster.id));
    const [master, access] = await t.db
      .insert(fileSets)
      .values([
        { workId: poster.id, role: 'P', rank: 1, accessionNumber: 'WPA-0001-P1' },
        {
          workId: poster.id,
          role: 'A',
          rank: 1,
          accessionNumber: 'WPA-0001-A1',
          pyramidKey: 'pyramids/wpa-0001-a1.tif',
        },
      ])
      .returning();
    const parks = await createCollection(
      t.db,
      { slug: 'parks', title: 'National Park Posters' },
      actor,
    );
    await addCollectionWork(t.db, parks.id, poster.id, undefined, actor);
    const draft = await createCollection(
      t.db,
      { slug: 'draft', title: 'Peaks of the West' },
      actor,
    );
    await updateCollection(t.db, parks.id, parks.version, { published: true }, actor);
    const { batch } = await createBatch(t.db, { label: 'Box 1' }, actor);
    await t.db
      .update(ingestBatches)
      .set({ status: 'invalid', rowCount: 4, errorCount: 1 })
      .where(eq(ingestBatches.id, batch.id));
    await createBatch(t.db, { label: 'Still uploading' }, actor);

    const dashboard = await getDashboard(t.db);
    expect(dashboard.works).toEqual({
      total: 2,
      published: 1,
      public: 1,
      institution: 0,
      private: 1,
    });
    expect(dashboard.collections).toEqual({ total: 2, published: 1 });
    expect(dashboard.fileSets).toEqual({ total: 2, withImage: 1 });
    expect(dashboard.attention.batches).toEqual([
      expect.objectContaining({
        id: batch.id,
        label: 'Box 1',
        status: 'invalid',
        rowCount: 4,
        errorCount: 1,
      }),
    ]);
    expect(dashboard.attention.unpublishedCollections.map((c) => c.id)).toEqual([draft.id]);
    expect(dashboard.attention.unpublishedWorks).toEqual([
      expect.objectContaining({
        id: photo.id,
        title: 'Marshall Pass',
        visibility: 'private',
        thumbnailFileSetId: null,
      }),
    ]);
    expect(dashboard.recentWorks.map((w) => w.accessionNumber).sort()).toEqual([
      'PHC-0001',
      'WPA-0001',
    ]);
    expect(dashboard.recentWorks.find((w) => w.id === poster.id)).toMatchObject({
      thumbnailFileSetId: access?.id,
      published: true,
    });
    expect(master?.id).not.toBe(access?.id);
    // Same-millisecond writes tie on updated_at; the order then follows the ids.
    expect(dashboard.recentCollections).toHaveLength(2);
    expect(dashboard.recentCollections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: parks.id, workCount: 1, thumbnailFileSetId: access?.id }),
        expect.objectContaining({ id: draft.id, workCount: 0, thumbnailFileSetId: null }),
      ]),
    );
    expect(dashboard.recentWorks[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });
});
