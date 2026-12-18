import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  createCollection,
  createWork,
  deleteCollection,
  searchWorks,
  updateCollection,
  updateWork,
  type Collection,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

// A collection change that every member's document shows (publish, unpublish, visibility,
// rename, delete) rebuilds those documents in the same transaction.

const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

async function memberOf(slug: string, title: string): Promise<Collection> {
  const work = await createWork(
    t.db,
    {
      accessionNumber: `${slug}-1`,
      mods: { titleInfo: [{ title: 'Burros at a silver mine' }] },
      visibility: 'public',
    },
    actor,
  );
  await updateWork(t.db, work.id, work.version, { published: true }, actor);
  const collection = await createCollection(t.db, { slug, title, visibility: 'public' }, actor);
  await addCollectionWork(t.db, collection.id, work.id, undefined, actor);
  return collection;
}

const byCollection = (id: string) =>
  searchWorks(t.db, { limit: 10, filters: { collection: [id] } });

describe('collection fan-out to member documents', () => {
  it('publishing after works were added reaches the members (and unpublishing removes it)', async () => {
    const c = await memberOf('mines', 'Colorado Mining Views');
    expect((await byCollection(c.id)).total).toBe(0);
    expect((await searchWorks(t.db, { q: 'mining views', limit: 10 })).total).toBe(0);

    const published = await updateCollection(t.db, c.id, c.version, { published: true }, actor);
    expect((await byCollection(c.id)).total).toBe(1);
    const hits = await searchWorks(t.db, { q: 'mining views', limit: 10 });
    expect(hits.total).toBe(1);
    expect(hits.facets.collection.map((f) => f.value)).toContain(c.id);

    await updateCollection(t.db, c.id, published.version, { published: false }, actor);
    expect((await byCollection(c.id)).total).toBe(0);
  });

  it('a rename, a visibility change and a delete reach the members', async () => {
    let c = await memberOf('rails', 'Narrow gauge');
    c = await updateCollection(t.db, c.id, c.version, { published: true }, actor);
    c = await updateCollection(t.db, c.id, c.version, { title: 'Tramway pictures' }, actor);
    expect((await searchWorks(t.db, { q: 'tramway', limit: 10 })).total).toBe(1);
    expect((await searchWorks(t.db, { q: 'narrow gauge', limit: 10 })).total).toBe(0);

    c = await updateCollection(t.db, c.id, c.version, { visibility: 'private' }, actor);
    expect((await byCollection(c.id)).total).toBe(0);
    c = await updateCollection(t.db, c.id, c.version, { visibility: 'public' }, actor);
    expect((await byCollection(c.id)).total).toBe(1);

    await deleteCollection(t.db, c.id, c.version, actor);
    expect((await byCollection(c.id)).total).toBe(0);
    expect((await searchWorks(t.db, { q: 'tramway', limit: 10 })).total).toBe(0);
  });
});
