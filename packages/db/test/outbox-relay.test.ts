import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  appendOutbox,
  changedFields,
  claimOutboxEvents,
  createCollection,
  createWork,
  OUTBOX_LEASE_SECONDS,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_RETRY_SECONDS,
  outbox,
  outboxBacklog,
  pruneOutbox,
  settleOutboxEvents,
  updateCollection,
  updateWork,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/** The relay's side of the outbox (S11a, ADR 0039): leases, settlement, backlog, retention. */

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

const actor = { username: 'relay-test' };
const event = (n: number) => ({
  eventType: 'work.changed' as const,
  id: `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  version: n,
  change: 'updated' as const,
  actor: 'x',
});

async function append(count: number) {
  for (let n = 1; n <= count; n += 1) await appendOutbox(t.db, event(n));
}

describe('claimOutboxEvents', () => {
  it('leases the oldest pending rows in id order and counts the attempt', async () => {
    await append(3);
    const claimed = await claimOutboxEvents(t.db, 2);
    expect(claimed.map((e) => e.aggregateVersion)).toEqual([1, 2]);
    expect(claimed[0]).toMatchObject({
      aggregate: 'work',
      eventType: 'work.changed',
      attempts: 1,
      payload: { id: event(1).id, version: 1, change: 'updated', actor: 'x' },
    });
    expect(claimed[0]?.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(Math.abs(Date.parse(claimed[0]?.createdAt ?? '') - Date.now())).toBeLessThan(60_000);
    // Leased rows are skipped until their lease expires: the next claim takes the third.
    expect((await claimOutboxEvents(t.db, 10)).map((e) => e.aggregateVersion)).toEqual([3]);
    expect(await claimOutboxEvents(t.db, 10)).toEqual([]);
  });

  it('reclaims a row whose lease expired without settling', async () => {
    await append(1);
    await claimOutboxEvents(t.db, 10);
    await t.client.exec(
      `update outbox set claimed_at = now() - interval '${OUTBOX_LEASE_SECONDS + 1} seconds'`,
    );
    const [again] = await claimOutboxEvents(t.db, 10);
    expect(again?.attempts).toBe(2);
  });

  it('leaves rows that used up their attempts pending, for the backlog alarm', async () => {
    await append(1);
    await t.client.exec(`update outbox set attempts = ${OUTBOX_MAX_ATTEMPTS}`);
    expect(await claimOutboxEvents(t.db, 10)).toEqual([]);
    expect(await outboxBacklog(t.db)).toMatchObject({ pending: 1, exhausted: 1 });
  });
});

describe('settleOutboxEvents', () => {
  it('marks published rows done and retries failed ones a minute later', async () => {
    await append(2);
    const [first, second] = await claimOutboxEvents(t.db, 10);
    if (!first || !second) throw new Error('nothing claimed');
    await settleOutboxEvents(t.db, {
      published: [first.id],
      failed: [{ id: second.id, error: 'ThrottlingException: Rate exceeded' }],
    });
    const rows = await t.db.select().from(outbox).orderBy(outbox.id);
    expect(rows[0]?.doneAt).not.toBeNull();
    expect(rows[1]).toMatchObject({
      doneAt: null,
      lastError: 'ThrottlingException: Rate exceeded',
    });
    // Not at once (the same run moves on) ...
    expect(await claimOutboxEvents(t.db, 10)).toEqual([]);
    // ... but once OUTBOX_RETRY_SECONDS have passed, with its attempts counted.
    await t.client.exec(
      `update outbox set claimed_at = claimed_at - interval '${OUTBOX_RETRY_SECONDS} seconds'`,
    );
    expect((await claimOutboxEvents(t.db, 10)).map((e) => [e.id, e.attempts])).toEqual([
      [second.id, 2],
    ]);
  });

  it('is a no-op for an empty settlement', async () => {
    await expect(settleOutboxEvents(t.db, { published: [], failed: [] })).resolves.toBeUndefined();
  });
});

describe('outboxBacklog and pruneOutbox', () => {
  it('reports the pending count and the age of the oldest pending change', async () => {
    expect(await outboxBacklog(t.db)).toEqual({
      pending: 0,
      oldestPendingSeconds: null,
      exhausted: 0,
    });
    await append(2);
    await t.client.exec(`update outbox set created_at = now() - interval '90 seconds'`);
    const backlog = await outboxBacklog(t.db);
    expect(backlog.pending).toBe(2);
    expect(backlog.oldestPendingSeconds).toBeGreaterThanOrEqual(90);
  });

  it('deletes rows published longer ago than the retention, and only those', async () => {
    await append(3);
    await t.client.exec(`
      update outbox set done_at = now() - interval '31 days' where aggregate_version = 1;
      update outbox set done_at = now() - interval '1 day' where aggregate_version = 2;`);
    expect(await pruneOutbox(t.db)).toBe(1);
    const left = await t.db.select({ v: outbox.aggregateVersion }).from(outbox);
    expect(left.map((row) => row.v).sort()).toEqual([2, 3]);
  });
});

describe('fields on updated events', () => {
  it('lists the keys a change set carries', () => {
    expect(changedFields({ published: true, mods: undefined, visibility: 'public' })).toEqual([
      'published',
      'visibility',
    ]);
  });

  it('names what a work or collection update changed', async () => {
    const work = await createWork(
      t.db,
      { accessionNumber: 'relay-fields-1', mods: { titleInfo: [{ title: 'Fields' }] } },
      actor,
    );
    await updateWork(t.db, work.id, work.version, { published: true, visibility: 'public' }, actor);
    const collection = await createCollection(t.db, { slug: 'relay-fields', title: 'F' }, actor);
    await updateCollection(t.db, collection.id, collection.version, { featured: true }, actor);
    const updates = await t.db
      .select({ payload: outbox.payload })
      .from(outbox)
      .where(eq(sql`${outbox.payload} ->> 'change'`, 'updated'))
      .orderBy(outbox.id);
    expect(updates.map((row) => row.payload['fields'])).toEqual([
      ['published', 'visibility'],
      ['featured'],
    ]);
  });
});
