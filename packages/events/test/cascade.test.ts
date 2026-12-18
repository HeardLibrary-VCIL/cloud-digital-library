import {
  addCollectionWork,
  createCollection,
  createWork,
  MAX_INLINE_FANOUT,
  rowsOf,
  searchWorks,
  updateCollection,
  updateWork,
  type Collection,
  type Database,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CASCADE_NUDGE_INTERVAL_MS,
  CASCADE_TIME_RESERVE_MS,
  cascadeCollection,
  continuationBody,
  handleCascadeMessages,
  startsCascade,
  type CascadeDeps,
  type CascadeJob,
} from '../src/index.js';
import { silentLogger } from './fixtures.js';

/** The collection cascade (S11b, ADR 0042): member documents follow collection changes. */

const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.client.exec('delete from outbox');
});

let messages = 0;

/** The SQS message the stage bus delivers for a collection change. */
function changed(
  collectionId: string,
  change: string,
  fields?: string[],
): { messageId: string; body: string } {
  messages += 1;
  return {
    messageId: `m-${messages}`,
    body: JSON.stringify({
      version: '0',
      source: 'cdl.db',
      'detail-type': 'collection.changed',
      detail: {
        id: collectionId,
        version: 2,
        change,
        actor: 'curator',
        ...(fields !== undefined ? { fields } : {}),
        outboxId: messages,
        aggregate: 'collection',
        occurredAt: '2026-11-03T00:00:00.000Z',
      },
    }),
  };
}

function harness(overrides: Partial<CascadeDeps> = {}) {
  const continued: CascadeJob[] = [];
  let nudges = 0;
  const deps: CascadeDeps = {
    db: t.db,
    nudge: () => {
      nudges += 1;
      return Promise.resolve();
    },
    continueLater: (job) => {
      continued.push(job);
      return Promise.resolve();
    },
    logger: silentLogger,
    remainingMs: () => 100_000,
    ...overrides,
  };
  return { deps, continued, nudges: () => nudges };
}

let works = 0;

/** A published public work in a collection (made public and published unless asked). */
async function collectionWithMembers(
  slug: string,
  title: string,
  members: number,
  options: { readonly published?: boolean; readonly visibility?: 'public' | 'private' } = {},
): Promise<{ collection: Collection; workIds: string[] }> {
  const collection = await createCollection(
    t.db,
    {
      slug,
      title,
      visibility: options.visibility ?? 'public',
      published: options.published ?? true,
    },
    actor,
  );
  const workIds: string[] = [];
  for (let i = 0; i < members; i += 1) {
    works += 1;
    const work = await createWork(
      t.db,
      {
        accessionNumber: `cascade-${works}`,
        mods: { titleInfo: [{ title: `Photograph ${works}` }] },
        visibility: 'public',
      },
      actor,
    );
    await updateWork(t.db, work.id, work.version, { published: true }, actor);
    await addCollectionWork(t.db, collection.id, work.id, undefined, actor);
    workIds.push(work.id);
  }
  return { collection, workIds };
}

const byCollection = async (id: string) =>
  (await searchWorks(t.db, { limit: 10, filters: { collection: [id] } })).total;

const matching = async (q: string) => (await searchWorks(t.db, { q, limit: 10 })).total;

/** A change straight in the table, as if the writer had left the members (no inline rebuild). */
async function setCollection(id: string, assignment: ReturnType<typeof sql>) {
  await t.db.execute(sql`update collections set ${assignment} where id = ${id}::uuid`);
}

async function rebuiltEvents() {
  return rowsOf<{ id: string; payload: Record<string, unknown> }>(
    await t.db.execute(sql`
      select aggregate_id as id, payload from outbox
      where payload->>'change' = 'document-rebuilt' order by id`),
  );
}

describe('startsCascade', () => {
  it('starts on deletes and on updates of a field the documents show', () => {
    expect(startsCascade({ change: 'deleted' })).toBe(true);
    for (const field of ['title', 'slug', 'published', 'visibility']) {
      expect(startsCascade({ change: 'updated', fields: ['description', field] })).toBe(true);
    }
    expect(startsCascade({ change: 'updated' })).toBe(true);
    expect(startsCascade({ change: 'updated', fields: ['description', 'featured'] })).toBe(false);
    expect(startsCascade({ change: 'updated', fields: ['representativeWorkId'] })).toBe(false);
    for (const change of ['created', 'member-added', 'member-moved', 'member-removed']) {
      expect(startsCascade({ change })).toBe(false);
    }
  });
});

describe('handleCascadeMessages', () => {
  it('a rename reaches every member’s document, with one document-rebuilt event each', async () => {
    const { collection, workIds } = await collectionWithMembers('rails', 'Narrow gauge', 3);
    await t.client.exec('delete from outbox');
    await setCollection(collection.id, sql`title = 'Tramway pictures'`);
    expect(await matching('tramway')).toBe(0);

    const h = harness();
    const result = await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['title'])] as never,
    });
    expect(result.batchItemFailures).toEqual([]);
    expect(await matching('tramway')).toBe(3);
    expect(await matching('narrow gauge')).toBe(0);
    const events = await rebuiltEvents();
    expect(events.map((e) => e.id)).toEqual([...workIds].sort());
    expect(events[0]?.payload).toMatchObject({
      change: 'document-rebuilt',
      actor: 'curator',
      collectionId: collection.id,
      version: 2,
    });
    expect(h.nudges()).toBe(1);
  });

  it('publishing lists the collection on its members, unpublishing takes it off', async () => {
    const { collection } = await collectionWithMembers('mines', 'Colorado Mining Views', 2, {
      published: false,
    });
    expect(await byCollection(collection.id)).toBe(0);
    const h = harness();

    await setCollection(collection.id, sql`published = true`);
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['published'])] as never,
    });
    expect(await byCollection(collection.id)).toBe(2);
    expect(await matching('mining views')).toBe(2);

    // Unlisted: the memberships no longer say; the documents still listing it do.
    await setCollection(collection.id, sql`published = false`);
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['published'])] as never,
    });
    expect(await byCollection(collection.id)).toBe(0);
    expect(await matching('mining views')).toBe(0);
  });

  it('signals every member after the writer already rebuilt them inline (unpublish, private)', async () => {
    // Found live on demo: with at most MAX_INLINE_FANOUT members the write rebuilds the
    // documents itself, so no document lists the collection by the time the cascade runs; the
    // members still need their document-rebuilt events, which invalidate their manifests.
    const { collection, workIds } = await collectionWithMembers('posters', 'Park posters', 2);
    const h = harness();
    let c = await updateCollection(
      t.db,
      collection.id,
      collection.version,
      { published: false },
      actor,
    );
    expect(await byCollection(collection.id)).toBe(0);
    await t.client.exec('delete from outbox');
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['published'])] as never,
    });
    expect((await rebuiltEvents()).map((e) => e.id)).toEqual([...workIds].sort());

    c = await updateCollection(t.db, c.id, c.version, { published: true }, actor);
    await updateCollection(t.db, c.id, c.version, { visibility: 'private' }, actor);
    await t.client.exec('delete from outbox');
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['visibility'])] as never,
    });
    expect((await rebuiltEvents()).map((e) => e.id)).toEqual([...workIds].sort());
    expect(await byCollection(collection.id)).toBe(0);
  });

  it('a visibility change reaches the members both ways', async () => {
    const { collection } = await collectionWithMembers('ships', 'Harbour scenes', 2);
    const h = harness();
    await setCollection(collection.id, sql`visibility = 'private'`);
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['visibility'])] as never,
    });
    expect(await byCollection(collection.id)).toBe(0);

    await setCollection(collection.id, sql`visibility = 'public'`);
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['visibility'])] as never,
    });
    expect(await byCollection(collection.id)).toBe(2);
  });

  it('a delete takes the collection off its former members, found through their documents', async () => {
    const { collection, workIds } = await collectionWithMembers('mills', 'Paper mills', 2);
    await t.client.exec('delete from outbox');
    // The memberships cascade away with the row.
    await t.db.execute(sql`delete from collections where id = ${collection.id}::uuid`);
    expect(await byCollection(collection.id)).toBe(2);

    const h = harness();
    await handleCascadeMessages(h.deps, { Records: [changed(collection.id, 'deleted')] as never });
    expect(await byCollection(collection.id)).toBe(0);
    expect(await matching('paper mills')).toBe(0);
    expect((await rebuiltEvents()).map((e) => e.id)).toEqual([...workIds].sort());

    // Nothing lists it any more: a replay has nothing to do.
    await t.client.exec('delete from outbox');
    await handleCascadeMessages(h.deps, { Records: [changed(collection.id, 'deleted')] as never });
    expect(await rebuiltEvents()).toEqual([]);
  });

  it('is idempotent: replays and late events converge on the current state', async () => {
    const { collection } = await collectionWithMembers('kilns', 'Brick kilns', 2);
    const h = harness();
    await setCollection(collection.id, sql`title = 'Lime kilns'`);
    const rename = changed(collection.id, 'updated', ['title']);
    await handleCascadeMessages(h.deps, { Records: [rename] as never });
    const docs = async () =>
      rowsOf<{ doc: unknown; search: string; facet: string[] }>(
        await t.db.execute(sql`
          select doc - 'updatedAt' as doc, search::text as search, facet_collections as facet
          from work_documents where facet_collections @> array[${collection.id}::text]
          order by work_id`),
      );
    const once = await docs();
    await handleCascadeMessages(h.deps, { Records: [rename, rename] as never });
    expect(await docs()).toEqual(once);
    expect(await matching('lime kilns')).toBe(2);

    // The collection was unpublished since: the rename arriving late changes nothing back.
    await setCollection(collection.id, sql`published = false`);
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['published'])] as never,
    });
    await handleCascadeMessages(h.deps, { Records: [rename] as never });
    expect(await byCollection(collection.id)).toBe(0);
  });

  it('ignores changes the documents do not show, and other messages', async () => {
    const { collection } = await collectionWithMembers('bells', 'Church bells', 1);
    await t.client.exec('delete from outbox');
    await setCollection(collection.id, sql`title = 'Bell towers'`);
    const h = harness();
    const result = await handleCascadeMessages(h.deps, {
      Records: [
        changed(collection.id, 'updated', ['description', 'featured']),
        changed(collection.id, 'member-added'),
        changed(collection.id, 'created'),
        { messageId: 'junk', body: 'not json' },
        { messageId: 'other', body: JSON.stringify({ source: 'aws.s3', detail: {} }) },
      ] as never,
    });
    expect(result.batchItemFailures).toEqual([]);
    expect(await rebuiltEvents()).toEqual([]);
    expect(await matching('bell towers')).toBe(0);
    expect(h.nudges()).toBe(0);
  });

  it('runs one cascade per collection however many of its messages are in the batch', async () => {
    const { collection } = await collectionWithMembers('forts', 'Old forts', 2);
    await t.client.exec('delete from outbox');
    const h = harness();
    await handleCascadeMessages(h.deps, {
      Records: [
        {
          messageId: 'c',
          body: continuationBody({
            collectionId: collection.id,
            actor: 'x',
            after: 'ffffffff-ffff-7fff-bfff-ffffffffffff',
          }),
        },
        changed(collection.id, 'updated', ['title']),
        changed(collection.id, 'updated', ['slug']),
      ] as never,
    });
    // The fresh change started from the first page, so the continuation added nothing.
    expect(await rebuiltEvents()).toHaveLength(2);
  });

  it('reports every message of a failed cascade back to SQS', async () => {
    const failing = {
      transaction: () => Promise.reject(new Error('Aurora is resuming')),
    } as unknown as Database;
    const h = harness({ db: failing });
    const a = changed('0190a000-0000-7000-8000-00000000000a', 'deleted');
    const b = changed('0190a000-0000-7000-8000-00000000000a', 'updated', ['title']);
    const result = await handleCascadeMessages(h.deps, { Records: [a, b] as never });
    expect(result.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual(
      [a.messageId, b.messageId].sort(),
    );
  });
});

describe('collections larger than the inline fan-out', () => {
  const MEMBERS = 1_200;
  let collection: Collection;
  let workIds: string[];

  beforeAll(async () => {
    collection = await createCollection(
      t.db,
      { slug: 'big', title: 'Glass plate negatives', visibility: 'public', published: true },
      actor,
    );
    workIds = rowsOf<{ id: string }>(
      await t.db.execute(sql`
        insert into works (accession_number, profile_version, mods, visibility, published,
          created_by, updated_by)
        select 'big-' || g, '0',
          jsonb_build_object('titleInfo', jsonb_build_array(jsonb_build_object('title', 'Plate ' || g))),
          'public', true, 'curator', 'curator'
        from generate_series(1, ${MEMBERS}) as g
        returning id`),
    )
      .map((row) => row.id)
      .sort();
    await t.db.execute(sql`
      insert into collection_works (collection_id, work_id, position)
      select ${collection.id}::uuid, w.id, row_number() over (order by w.id)
      from works as w where w.accession_number like 'big-%'`);
    await t.db.execute(sql`
      select rebuild_work_document(id) from works where accession_number like 'big-%'`);
  });

  it('pages through 500 members a transaction after a rename the writer left to it', async () => {
    expect(MEMBERS).toBeGreaterThan(MAX_INLINE_FANOUT);
    expect(await byCollection(collection.id)).toBe(MEMBERS);
    collection = await updateCollection(
      t.db,
      collection.id,
      collection.version,
      { title: 'Lantern slides' },
      actor,
    );
    expect(await matching('lantern slides')).toBe(0);
    await t.client.exec('delete from outbox');

    let clock = 0;
    const h = harness({ now: () => clock });
    const pages: number[] = [];
    const db = new Proxy(t.db, {
      get(target, key, receiver) {
        if (key === 'transaction') {
          return (...args: Parameters<Database['transaction']>) => {
            pages.push(1);
            clock += 1_000;
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const result = await handleCascadeMessages(
      { ...h.deps, db },
      { Records: [changed(collection.id, 'updated', ['title'])] as never },
    );
    expect(result.batchItemFailures).toEqual([]);
    expect(pages).toHaveLength(3);
    expect(await matching('lantern slides')).toBe(MEMBERS);
    expect(await matching('glass plate')).toBe(0);
    const events = await rebuiltEvents();
    expect(events.map((e) => e.id)).toEqual(workIds);
    // After the first page, then once more at the end: the pages came within the interval.
    expect(CASCADE_NUDGE_INTERVAL_MS).toBeGreaterThan(3_000);
    expect(h.nudges()).toBe(2);
  });

  it('leaves the rest on its queue when time runs short, and the continuation finishes it', async () => {
    await setCollection(collection.id, sql`title = 'Magic lantern'`);
    await t.client.exec('delete from outbox');
    const times = [100_000, CASCADE_TIME_RESERVE_MS - 1];
    const h = harness({ remainingMs: () => times.shift() ?? 0 });
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['title'])] as never,
    });
    expect(h.continued).toEqual([
      { collectionId: collection.id, actor: 'curator', after: workIds[499] },
    ]);
    expect(await rebuiltEvents()).toHaveLength(500);
    expect(await matching('magic lantern')).toBe(500);

    const job = h.continued[0];
    if (job === undefined) throw new Error('no continuation');
    const rest = harness();
    await handleCascadeMessages(rest.deps, {
      Records: [{ messageId: 'next', body: continuationBody(job) }] as never,
    });
    expect(rest.continued).toEqual([]);
    expect(await rebuiltEvents()).toHaveLength(MEMBERS);
    expect(await matching('magic lantern')).toBe(MEMBERS);
  });

  it('continues from the start when time ran out before the first page', async () => {
    const h = harness({ remainingMs: () => 0 });
    const outcome = await cascadeCollection(h.deps, { collectionId: collection.id, actor: 'a' });
    expect(outcome).toEqual({ rebuilt: 0, done: false });
    await handleCascadeMessages(h.deps, {
      Records: [changed(collection.id, 'updated', ['title'])] as never,
    });
    expect(h.continued).toEqual([{ collectionId: collection.id, actor: 'curator' }]);
    expect(h.nudges()).toBe(0);
  });
});
