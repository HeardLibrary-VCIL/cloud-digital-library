import {
  addCollectionWork,
  createCollection,
  createWork,
  searchWorks,
  updateCollection,
  updateWork,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENT_SOURCE,
  handleCascadeMessages,
  handleInvalidationEvents,
  relayOutbox,
  type BusEntry,
  type Invalidator,
} from '../src/index.js';
import { silentLogger } from './fixtures.js';

/**
 * S11b end to end on PGlite (build plan S11: "rename collection -> search and manifests updated
 * within 60 s"): the writer's outbox row goes through the relay to the cascade and the
 * invalidator, the cascade's own events go through the relay again, and the invalidation names
 * search and every member's manifest.
 */

const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

/** What the stage bus delivers to a queue: the EventBridge event as the message body. */
function sqsRecords(entries: readonly BusEntry[]) {
  return entries.map((entry) => ({
    messageId: `m-${entry.outboxId}`,
    body: JSON.stringify({
      version: '0',
      source: EVENT_SOURCE,
      'detail-type': entry.detailType,
      detail: JSON.parse(entry.detail) as unknown,
    }),
  }));
}

/** The relay with a bus that hands every event to the test. */
async function relay(): Promise<BusEntry[]> {
  const sent: BusEntry[] = [];
  await relayOutbox({
    db: t.db,
    publish: (entries) => {
      sent.push(...entries);
      return Promise.resolve([]);
    },
    logger: silentLogger,
    remainingMs: () => 60_000,
  });
  return sent;
}

describe('a collection rename, end to end', () => {
  it('updates search and invalidates the members’ manifests and search', async () => {
    const collection = await createCollection(
      t.db,
      { slug: 'trams', title: 'Horse trams', visibility: 'public', published: true },
      actor,
    );
    const members: string[] = [];
    for (const n of [1, 2]) {
      const work = await createWork(
        t.db,
        {
          accessionNumber: `flow-${n}`,
          mods: { titleInfo: [{ title: `Depot ${n}` }] },
          visibility: 'public',
        },
        actor,
      );
      await updateWork(t.db, work.id, work.version, { published: true }, actor);
      await addCollectionWork(t.db, collection.id, work.id, undefined, actor);
      members.push(work.id);
    }
    await relay();

    await updateCollection(t.db, collection.id, collection.version, { title: 'Cable cars' }, actor);
    const first = await relay();
    expect(first.map((entry) => entry.detailType)).toEqual(['collection.changed']);

    const invalidations: (readonly string[])[] = [];
    const invalidate: Invalidator = (paths) => {
      invalidations.push(paths);
      return Promise.resolve();
    };
    let nudged = 0;
    const cascade = await handleCascadeMessages(
      {
        db: t.db,
        nudge: () => {
          nudged += 1;
          return Promise.resolve();
        },
        continueLater: () => Promise.reject(new Error('not expected')),
        logger: silentLogger,
        remainingMs: () => 100_000,
      },
      { Records: sqsRecords(first) as never },
    );
    expect(cascade.batchItemFailures).toEqual([]);
    expect(nudged).toBe(1);
    await handleInvalidationEvents(
      { invalidate, logger: silentLogger },
      { Records: sqsRecords(first) as never },
    );

    const second = await relay();
    expect(
      second.map((entry) => {
        const { id, change } = JSON.parse(entry.detail) as { change: string; id: string };
        return { id, change };
      }),
    ).toEqual([...members].sort().map((id) => ({ id, change: 'document-rebuilt' })));
    await handleInvalidationEvents(
      { invalidate, logger: silentLogger },
      { Records: sqsRecords(second) as never },
    );

    expect((await searchWorks(t.db, { q: 'cable cars', limit: 10 })).total).toBe(2);
    expect((await searchWorks(t.db, { q: 'horse trams', limit: 10 })).total).toBe(0);
    expect(invalidations).toEqual([
      ['/api/v1/collections*', `/api/v1/iiif/collections/${collection.id}`],
      [
        ...[...members].sort().map((id) => `/api/v1/iiif/manifests/${id}`),
        '/api/v1/search*',
        ...[...members].sort().map((id) => `/api/v1/works/${id}`),
      ],
    ]);
  });
});
