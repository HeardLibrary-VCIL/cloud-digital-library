import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { appendOutbox, outbox } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  busEntry,
  cloudWatchBacklogReporter,
  eventBridgePublisher,
  NO_NUDGE,
  relayNudge,
  relayNudgeFromEnv,
  relayOutbox,
  sweepOutbox,
  type BusEntry,
  type Publisher,
} from '../src/index.js';
import { silentLogger } from './fixtures.js';

/** The value, which the test expects to be there. */
function defined<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}

/** The outbox relay (S11a, ADR 0039): leases rows, puts them on the bus, settles them. */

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

const workEvent = (n: number) => ({
  eventType: 'work.changed' as const,
  id: `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  version: n,
  change: 'file-set-added' as const,
  actor: 'ingest',
  fileSetId: `0190a000-0000-7000-9000-${String(n).padStart(12, '0')}`,
});

function recording(reject: (entry: BusEntry) => string | undefined = () => undefined) {
  const sent: BusEntry[] = [];
  const publish: Publisher = (entries) => {
    sent.push(...entries);
    return Promise.resolve(
      entries.flatMap((entry) => {
        const error = reject(entry);
        return error === undefined ? [] : [{ outboxId: entry.outboxId, error }];
      }),
    );
  };
  return { sent, publish };
}

describe('relayOutbox', () => {
  it('publishes pending rows oldest first, as one bus event each, and marks them done', async () => {
    for (let n = 1; n <= 3; n += 1) await appendOutbox(t.db, workEvent(n));
    const bus = recording();
    const outcome = await relayOutbox({
      db: t.db,
      publish: bus.publish,
      logger: silentLogger,
      remainingMs: () => 60_000,
      batchSize: 2,
    });
    expect(outcome).toEqual({ published: 3, failed: 0, drained: true });
    expect(bus.sent.map((entry) => entry.detailType)).toEqual([
      'work.changed',
      'work.changed',
      'work.changed',
    ]);
    const detail = JSON.parse(defined(bus.sent[0]).detail) as Record<string, unknown>;
    const payload: Record<string, unknown> = { ...workEvent(1) };
    delete payload['eventType'];
    expect(detail).not.toHaveProperty('eventType');
    expect(detail).toMatchObject({
      ...payload,
      aggregate: 'work',
      outboxId: defined(bus.sent[0]).outboxId,
    });
    expect(Date.parse(String(detail['occurredAt']))).not.toBeNaN();
    const rows = await t.db.select().from(outbox);
    expect(rows.every((row) => row.doneAt !== null)).toBe(true);
    // A second run finds nothing: replays come only from the consumers' side.
    const quiet = recording();
    expect(
      await relayOutbox({
        db: t.db,
        publish: quiet.publish,
        logger: silentLogger,
        remainingMs: () => 60_000,
      }),
    ).toEqual({ published: 0, failed: 0, drained: true });
    expect(quiet.sent).toEqual([]);
  });

  it('keeps rejected rows pending with their error, without retrying them in the same run', async () => {
    for (let n = 1; n <= 2; n += 1) await appendOutbox(t.db, workEvent(n));
    const bus = recording((entry) =>
      (JSON.parse(entry.detail) as { version: number }).version === 2
        ? 'InternalFailure: x'
        : undefined,
    );
    const outcome = await relayOutbox({
      db: t.db,
      publish: bus.publish,
      logger: silentLogger,
      remainingMs: () => 60_000,
    });
    expect(outcome).toEqual({ published: 1, failed: 1, drained: true });
    expect(bus.sent).toHaveLength(2);
    const rows = await t.db.select().from(outbox).orderBy(outbox.id);
    expect(rows.map((row) => [row.doneAt !== null, row.lastError])).toEqual([
      [true, null],
      [false, 'InternalFailure: x'],
    ]);
  });

  it('stops for time with rows left, so the caller continues', async () => {
    await appendOutbox(t.db, workEvent(1));
    const bus = recording();
    expect(
      await relayOutbox({
        db: t.db,
        publish: bus.publish,
        logger: silentLogger,
        remainingMs: () => 1_000,
      }),
    ).toEqual({ published: 0, failed: 0, drained: false });
    expect(bus.sent).toEqual([]);
  });
});

describe('eventBridgePublisher', () => {
  const events = mockClient(EventBridgeClient);
  beforeEach(() => events.reset());

  const entries = (n: number): BusEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      outboxId: i + 1,
      detailType: 'work.changed',
      detail: `{"n":${i}}`,
    }));

  it('puts at most ten entries a call on the named bus with source cdl.db', async () => {
    events.on(PutEventsCommand).callsFake((input: { Entries: unknown[] }) => ({
      FailedEntryCount: 0,
      Entries: input.Entries.map((_, i) => ({ EventId: `e${i}` })),
    }));
    const failed = await eventBridgePublisher(new EventBridgeClient({}), 'cdl-test')(entries(12));
    expect(failed).toEqual([]);
    const calls = events.commandCalls(PutEventsCommand);
    expect(calls.map((call) => call.args[0].input.Entries?.length)).toEqual([10, 2]);
    expect(defined(calls[0]).args[0].input.Entries?.[0]).toEqual({
      EventBusName: 'cdl-test',
      Source: 'cdl.db',
      DetailType: 'work.changed',
      Detail: '{"n":0}',
    });
  });

  it('reports the entries the bus rejected, and a whole failed call as every entry failed', async () => {
    events
      .on(PutEventsCommand)
      .resolvesOnce({
        FailedEntryCount: 1,
        Entries: [
          { EventId: 'ok' },
          { ErrorCode: 'ThrottlingException', ErrorMessage: 'slow down' },
        ],
      })
      .rejectsOnce(new Error('network down'));
    const publish = eventBridgePublisher(new EventBridgeClient({}), 'cdl-test');
    expect(await publish(entries(2))).toEqual([
      { outboxId: 2, error: 'ThrottlingException: slow down' },
    ]);
    expect(await publish(entries(1))).toEqual([{ outboxId: 1, error: 'Error: network down' }]);
  });

  it('carries the payload, outbox id, aggregate and commit time in the detail', () => {
    const entry = busEntry({
      id: 7,
      aggregate: 'collection',
      aggregateId: 'c',
      aggregateVersion: 3,
      eventType: 'collection.changed',
      payload: { id: 'c', version: 3, change: 'updated', actor: 'a', fields: ['title'] },
      createdAt: '2026-10-27T10:00:00.000Z',
      attempts: 1,
    });
    expect(entry.detailType).toBe('collection.changed');
    expect(JSON.parse(entry.detail)).toEqual({
      id: 'c',
      version: 3,
      change: 'updated',
      actor: 'a',
      fields: ['title'],
      outboxId: 7,
      aggregate: 'collection',
      occurredAt: '2026-10-27T10:00:00.000Z',
    });
  });
});

describe('sweepOutbox', () => {
  it('prunes old published rows and reports the backlog as metrics', async () => {
    await appendOutbox(t.db, workEvent(1));
    await appendOutbox(t.db, workEvent(2));
    await t.client.exec(
      `update outbox set done_at = now() - interval '40 days' where aggregate_version = 1`,
    );
    const cloudWatch = mockClient(CloudWatchClient);
    cloudWatch.on(PutMetricDataCommand).resolves({});
    const outcome = await sweepOutbox({
      db: t.db,
      logger: silentLogger,
      report: cloudWatchBacklogReporter(new CloudWatchClient({}), 'test'),
    });
    expect(outcome.pruned).toBe(1);
    expect(outcome.backlog.pending).toBe(1);
    const metrics = defined(cloudWatch.commandCalls(PutMetricDataCommand)[0]).args[0].input;
    expect(metrics.Namespace).toBe('cdl');
    expect(metrics.MetricData?.map((m) => [m.MetricName, m.Value])).toEqual([
      ['OutboxPendingEvents', 1],
      ['OutboxOldestPendingAgeSeconds', expect.any(Number)],
      ['OutboxExhaustedEvents', 0],
    ]);
    expect(metrics.MetricData?.[0]?.Dimensions).toEqual([{ Name: 'Stage', Value: 'test' }]);
    cloudWatch.restore();
  });
});

describe('relay nudges', () => {
  const lambda = mockClient(LambdaClient);
  beforeEach(() => lambda.reset());

  it('invokes the relay asynchronously', async () => {
    lambda.on(InvokeCommand).resolves({ StatusCode: 202 });
    await relayNudge({ lambda: new LambdaClient({}), functionName: 'cdl-test-outbox-relay' })();
    const input = defined(lambda.commandCalls(InvokeCommand)[0]).args[0].input;
    expect(input).toMatchObject({ FunctionName: 'cdl-test-outbox-relay', InvocationType: 'Event' });
    expect(JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array))).toEqual({
      nudge: true,
    });
  });

  it('never fails the write that nudges: a failed invoke is only logged', async () => {
    lambda.on(InvokeCommand).rejects(new Error('throttled'));
    const warnings: unknown[] = [];
    await expect(
      relayNudge({
        lambda: new LambdaClient({}),
        functionName: 'f',
        logger: { warn: (...args: unknown[]) => void warnings.push(args) },
      })(),
    ).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it('does nothing when no relay is configured', async () => {
    expect(relayNudgeFromEnv(() => new LambdaClient({}), undefined, {})).toBe(NO_NUDGE);
    lambda.on(InvokeCommand).resolves({});
    await relayNudgeFromEnv(() => new LambdaClient({}), undefined, {
      CDL_OUTBOX_RELAY_FUNCTION: 'cdl-test-outbox-relay',
    })();
    expect(lambda.commandCalls(InvokeCommand)).toHaveLength(1);
  });
});
