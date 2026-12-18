import {
  createWork,
  rowsOf,
  searchWorks,
  suggestHeadings,
  updateWork,
  type Database,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLOCK_ALLOWANCE_MS, changedBefore, handleBrowseFacetEvents } from '../src/index.js';
import { silentLogger } from './fixtures.js';

/**
 * The browse-facets refresher (ADR 0046): browse counts, and suggestions while typing (ADR
 * 0053), follow the changes on the bus.
 */

const actor = { username: 'curator' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let messages = 0;

/** The SQS message the stage bus delivers for a change, put on the bus at `time`. */
function changed(time: Date): { messageId: string; body: string } {
  messages += 1;
  return {
    messageId: `m-${String(messages)}`,
    body: JSON.stringify({
      version: '0',
      source: 'cdl.db',
      'detail-type': 'work.changed',
      time: time.toISOString().replace(/\.\d+Z$/, 'Z'),
      detail: { id: '01a1a75e-ab68-7dbb-939a-b18f10d2c10c', change: 'updated', outboxId: messages },
    }),
  };
}

async function publishWork(accessionNumber: string): Promise<void> {
  const work = await createWork(
    t.db,
    { accessionNumber, mods: { titleInfo: [{ title: accessionNumber }] }, visibility: 'public' },
    actor,
  );
  await updateWork(t.db, work.id, 1, { published: true }, actor);
}

const total = async () => (await searchWorks(t.db, { limit: 1 })).total;
const refreshedAt = async () =>
  rowsOf<{ at: string | null }>(
    await t.db.execute(sql`select max(refreshed_at)::text as at from browse_facets`),
  )[0]?.at ?? null;

describe('changedBefore', () => {
  it('is the newest event time plus the clock allowance, or now for an unreadable one', () => {
    const at = new Date('2026-11-05T10:00:00Z');
    const later = new Date('2026-11-05T10:00:07Z');
    const event = { Records: [changed(later), changed(at)] as never[] };
    expect(changedBefore(event, 0).getTime()).toBe(later.getTime() + CLOCK_ALLOWANCE_MS);
    const odd = { Records: [{ messageId: 'x', body: 'not json' }] as never[] };
    expect(changedBefore(odd, 5_000).getTime()).toBe(5_000 + CLOCK_ALLOWANCE_MS);
  });
});

describe('handleBrowseFacetEvents', () => {
  it('counts the changes of a batch, then skips batches an earlier refresh covered', async () => {
    const deps = { db: t.db, logger: silentLogger };
    await publishWork('BFE-1');
    await handleBrowseFacetEvents(deps, { Records: [changed(new Date())] as never[] });
    expect(await total()).toBe(1);
    expect((await suggestHeadings(t.db, 'bfe')).map((s) => s.label)).toEqual(['BFE-1']);
    const first = await refreshedAt();

    await publishWork('BFE-2');
    // Browse counts trail until the change's batch arrives.
    expect(await total()).toBe(1);
    // A batch of changes from before the last refresh: already counted.
    const old = { Records: [changed(new Date(Date.now() - 60_000))] as never[] };
    expect(await handleBrowseFacetEvents(deps, old)).toEqual({ batchItemFailures: [] });
    expect(await refreshedAt()).toBe(first);
    // The new change's batch.
    await handleBrowseFacetEvents(deps, {
      Records: [changed(new Date(Date.now() + 5_000))] as never[],
    });
    expect(await total()).toBe(2);
    expect((await suggestHeadings(t.db, 'bfe')).map((s) => s.label)).toEqual(['BFE-1', 'BFE-2']);
  });

  it('refreshes when invoked by hand, without records', async () => {
    const deps = { db: t.db, logger: silentLogger };
    await handleBrowseFacetEvents(deps, {
      Records: [changed(new Date(Date.now() + 5_000))] as never[],
    });
    await publishWork('BFE-3');
    // Written around the outbox (a scripted load): nothing on the bus says so.
    await handleBrowseFacetEvents(deps, {});
    expect(await total()).toBe(3);
  });

  it('reports the whole batch back when the refresh fails', async () => {
    const failing = {
      transaction: () => Promise.reject(new Error('database resuming')),
    } as unknown as Database;
    const records = [changed(new Date()), changed(new Date())];
    expect(
      await handleBrowseFacetEvents(
        { db: failing, logger: silentLogger },
        { Records: records as never[] },
      ),
    ).toEqual({
      batchItemFailures: records.map((record) => ({ itemIdentifier: record.messageId })),
    });
  });
});
