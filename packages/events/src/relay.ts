import type { Logger } from '@aws-lambda-powertools/logger';
import {
  PutMetricDataCommand,
  StandardUnit,
  type CloudWatchClient,
} from '@aws-sdk/client-cloudwatch';
import { PutEventsCommand, type EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  claimOutboxEvents,
  outboxBacklog,
  pruneOutbox,
  settleOutboxEvents,
  type ClaimedOutboxEvent,
  type Executor,
  type OutboxBacklog,
} from '@cdl/db';
import { EVENT_SOURCE, OUTBOX_METRICS } from './layout.js';

/**
 * The outbox relay (S11a, ADR 0039): it leases pending outbox rows, puts each on the stage bus
 * as one EventBridge event and settles the rows one by one. It runs after commits (nudges) and
 * once a day (the sweep, which also prunes and reports the backlog), never on a timer, so Aurora
 * can stay paused while nothing changes.
 */

/** One event as it goes on the bus. */
export interface BusEntry {
  readonly outboxId: number;
  /** `work.changed` or `collection.changed`. */
  readonly detailType: string;
  /** The payload plus `outboxId`, `aggregate` and `occurredAt`, as JSON. */
  readonly detail: string;
}

/** Puts entries on the bus; resolves with the entries the bus rejected and why. */
export type Publisher = (
  entries: readonly BusEntry[],
) => Promise<readonly { readonly outboxId: number; readonly error: string }[]>;

/**
 * The bus form of an outbox row. Consumers dedupe on `outboxId` (deliveries are at least once)
 * and read current state rather than trusting `version` (events arrive in any order).
 */
export function busEntry(event: ClaimedOutboxEvent): BusEntry {
  return {
    outboxId: event.id,
    detailType: event.eventType,
    detail: JSON.stringify({
      ...event.payload,
      outboxId: event.id,
      aggregate: event.aggregate,
      occurredAt: event.createdAt,
    }),
  };
}

/** `PutEvents` takes at most ten entries a call. */
export const PUT_EVENTS_LIMIT = 10;

/** A publisher on the stage bus; `FailedEntryCount` makes every entry's outcome its own. */
export function eventBridgePublisher(client: EventBridgeClient, eventBusName: string): Publisher {
  return async (entries) => {
    const failed: { outboxId: number; error: string }[] = [];
    for (let i = 0; i < entries.length; i += PUT_EVENTS_LIMIT) {
      const chunk = entries.slice(i, i + PUT_EVENTS_LIMIT);
      try {
        const response = await client.send(
          new PutEventsCommand({
            Entries: chunk.map((entry) => ({
              EventBusName: eventBusName,
              Source: EVENT_SOURCE,
              DetailType: entry.detailType,
              Detail: entry.detail,
            })),
          }),
        );
        chunk.forEach((entry, index) => {
          const result = response.Entries?.[index];
          if (result?.ErrorCode !== undefined || result?.EventId === undefined) {
            failed.push({
              outboxId: entry.outboxId,
              error: `${result?.ErrorCode ?? 'NoEventId'}: ${result?.ErrorMessage ?? 'no event id returned'}`,
            });
          }
        });
      } catch (error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        for (const entry of chunk) failed.push({ outboxId: entry.outboxId, error: message });
      }
    }
    return failed;
  };
}

export interface RelayDeps {
  readonly db: Executor;
  readonly publish: Publisher;
  readonly logger: Pick<Logger, 'info' | 'warn'>;
  /** Milliseconds left in the invocation. */
  readonly remainingMs: () => number;
  /** Rows per lease (default 100). */
  readonly batchSize?: number;
}

export interface RelayOutcome {
  readonly published: number;
  readonly failed: number;
  /**
   * False when the run stopped for time with rows possibly still pending: the caller continues
   * in a fresh invocation.
   */
  readonly drained: boolean;
}

/** Stop leasing when fewer than this many milliseconds are left (a lease, publish and settle). */
export const RELAY_TIME_RESERVE_MS = 20_000;

/**
 * Publishes pending rows until none is left or time runs short. A rejected entry keeps its lease
 * for about a minute (`OUTBOX_RETRY_SECONDS`) with its error recorded, so this run moves on and
 * a later one (the Lambda's own retry of a failed run, the next nudge or the sweep) retries it,
 * up to the attempt limit.
 */
export async function relayOutbox(deps: RelayDeps): Promise<RelayOutcome> {
  const batchSize = deps.batchSize ?? 100;
  let published = 0;
  let failed = 0;
  while (deps.remainingMs() > RELAY_TIME_RESERVE_MS) {
    const claimed = await claimOutboxEvents(deps.db, batchSize);
    if (claimed.length === 0) return { published, failed, drained: true };
    const rejected = await deps.publish(claimed.map(busEntry));
    const rejectedIds = new Set(rejected.map((entry) => entry.outboxId));
    await settleOutboxEvents(deps.db, {
      published: claimed.filter((event) => !rejectedIds.has(event.id)).map((event) => event.id),
      failed: rejected.map((entry) => ({ id: entry.outboxId, error: entry.error })),
    });
    published += claimed.length - rejected.length;
    failed += rejected.length;
    if (rejected.length > 0) {
      deps.logger.warn('The bus rejected outbox events; they are retried in a minute', {
        rejected: rejected.slice(0, 10),
      });
    }
  }
  return { published, failed, drained: false };
}

/** Reports the backlog (CloudWatch metrics in production). */
export type BacklogReporter = (backlog: OutboxBacklog) => Promise<void>;

/** Backlog metrics in the `cdl` namespace with the stage as a dimension. */
export function cloudWatchBacklogReporter(
  client: CloudWatchClient,
  stage: string,
): BacklogReporter {
  return async (backlog) => {
    const dimensions = [{ Name: 'Stage', Value: stage }];
    await client.send(
      new PutMetricDataCommand({
        Namespace: OUTBOX_METRICS.namespace,
        MetricData: [
          {
            MetricName: OUTBOX_METRICS.pending,
            Dimensions: dimensions,
            Unit: StandardUnit.Count,
            Value: backlog.pending,
          },
          {
            MetricName: OUTBOX_METRICS.oldestPendingAge,
            Dimensions: dimensions,
            Unit: StandardUnit.Seconds,
            Value: backlog.oldestPendingSeconds ?? 0,
          },
          {
            MetricName: OUTBOX_METRICS.exhausted,
            Dimensions: dimensions,
            Unit: StandardUnit.Count,
            Value: backlog.exhausted,
          },
        ],
      }),
    );
  };
}

export interface SweepOutcome {
  readonly pruned: number;
  /** The backlog before this run published anything. */
  readonly backlog: OutboxBacklog;
}

/**
 * The daily sweep's housekeeping, before it relays like a nudge: delete rows published more
 * than 30 days ago and report the backlog, so rows a lost nudge left behind, or rows that keep
 * failing, show on the backlog alarm.
 */
export async function sweepOutbox(
  deps: Pick<RelayDeps, 'db' | 'logger'> & { readonly report: BacklogReporter },
): Promise<SweepOutcome> {
  const pruned = await pruneOutbox(deps.db);
  const backlog = await outboxBacklog(deps.db);
  await deps.report(backlog);
  deps.logger.info('Outbox sweep', { pruned, ...backlog });
  return { pruned, backlog };
}
