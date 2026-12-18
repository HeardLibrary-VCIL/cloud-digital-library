import type { Logger } from '@aws-lambda-powertools/logger';
import { CASCADE_PAGE_SIZE, rebuildCollectionDocumentsPage, type Database } from '@cdl/db';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { z } from 'zod';
import { CASCADE_FIELDS, EVENT_SOURCE } from './layout.js';
import type { Nudge } from './nudge.js';

/**
 * The collection cascade (S11b, ADR 0042): when a collection's title, slug, published flag or
 * visibility changes, or the collection is deleted (`collection.changed` on the stage bus,
 * through its SQS queue), it rebuilds the search documents of every work that lists or should
 * list the collection, `CASCADE_PAGE_SIZE` per transaction, each page appending one
 * `work.changed document-rebuilt` per work, and nudges the relay so those events reach the bus
 * (the CloudFront invalidator reads them).
 *
 * Idempotent: every page reads current rows, so duplicates, replays and events out of order
 * only rebuild documents again. A cascade that runs short of time leaves the rest on its own
 * queue (a continuation message) and goes on in another invocation.
 */

/** One collection's cascade, from the start or after a work id. */
export interface CascadeJob {
  readonly collectionId: string;
  /** The user whose change started it, for the `document-rebuilt` events. */
  readonly actor: string;
  readonly after?: string | undefined;
}

/** Whether a `collection.changed` event changes what members' documents say. */
export function startsCascade(detail: {
  readonly change: string;
  readonly fields?: readonly string[] | undefined;
}): boolean {
  if (detail.change === 'deleted') return true;
  if (detail.change !== 'updated') return false;
  // Events written before `fields` existed (ADR 0039) may have changed anything.
  if (detail.fields === undefined) return true;
  return detail.fields.some((field) => (CASCADE_FIELDS as readonly string[]).includes(field));
}

export interface CascadeDeps {
  readonly db: Database;
  /** Starts the outbox relay after documents were rebuilt (their events are pending). */
  readonly nudge: Nudge;
  /** Leaves the rest of a cascade on the queue, for another invocation. */
  readonly continueLater: (job: CascadeJob) => Promise<void>;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Milliseconds left in the invocation. */
  readonly remainingMs: () => number;
  /** Milliseconds since the epoch (tests set it). */
  readonly now?: () => number;
  readonly pageSize?: number;
}

/** Stop starting pages when fewer than this many milliseconds are left. */
export const CASCADE_TIME_RESERVE_MS = 30_000;

/**
 * The relay is nudged after the first page, then at most this often, then when the batch is
 * done: a large cascade's events flow while it runs, without an Invoke per page.
 */
export const CASCADE_NUDGE_INTERVAL_MS = 10_000;

interface Nudger {
  /** A page was committed: nudge unless one went out less than an interval ago. */
  committed(): Promise<void>;
  /** Nudge if pages were committed since the last nudge. */
  flush(): Promise<void>;
}

function throttled(nudge: Nudge, now: () => number): Nudger {
  let last = Number.NEGATIVE_INFINITY;
  let pending = false;
  const send = async () => {
    pending = false;
    last = now();
    await nudge();
  };
  return {
    async committed() {
      pending = true;
      if (now() - last >= CASCADE_NUDGE_INTERVAL_MS) await send();
    },
    async flush() {
      if (pending) await send();
    },
  };
}

export interface CascadeOutcome {
  /** Documents rebuilt by this run. */
  readonly rebuilt: number;
  /** False when time ran short with pages possibly left. */
  readonly done: boolean;
  /** Where an unfinished cascade continues; absent to start over (no page was rebuilt). */
  readonly next?: string;
}

async function runCascade(
  deps: CascadeDeps,
  job: CascadeJob,
  nudger: Nudger,
): Promise<CascadeOutcome> {
  let after = job.after;
  let rebuilt = 0;
  while (deps.remainingMs() > CASCADE_TIME_RESERVE_MS) {
    const page = await rebuildCollectionDocumentsPage(deps.db, {
      collectionId: job.collectionId,
      after,
      actor: job.actor,
      limit: deps.pageSize ?? CASCADE_PAGE_SIZE,
    });
    rebuilt += page.workIds.length;
    if (page.workIds.length > 0) await nudger.committed();
    if (page.next === undefined) return { rebuilt, done: true };
    after = page.next;
  }
  return { rebuilt, done: false, ...(after !== undefined ? { next: after } : {}) };
}

/** Runs one cascade until done or time runs short, then nudges the relay. */
export async function cascadeCollection(
  deps: CascadeDeps,
  job: CascadeJob,
): Promise<CascadeOutcome> {
  const nudger = throttled(deps.nudge, deps.now ?? Date.now);
  try {
    return await runCascade(deps, job, nudger);
  } finally {
    await nudger.flush();
  }
}

/** The part of a bus event the cascade reads (an EventBridge event as the SQS body). */
const CollectionChanged = z.object({
  source: z.literal(EVENT_SOURCE),
  'detail-type': z.literal('collection.changed'),
  detail: z.object({
    id: z.uuid(),
    change: z.string(),
    actor: z.string(),
    fields: z.array(z.string()).optional(),
  }),
});

/** The rest of a cascade, as `continueLater` queues it. */
const Continuation = z.strictObject({
  cascade: z.strictObject({
    collectionId: z.uuid(),
    actor: z.string(),
    after: z.uuid().optional(),
  }),
});

/** The body of a continuation message. */
export function continuationBody(job: CascadeJob): string {
  return JSON.stringify({
    cascade: {
      collectionId: job.collectionId,
      actor: job.actor,
      ...(job.after !== undefined ? { after: job.after } : {}),
    },
  });
}

function jobOf(body: string): CascadeJob | 'ignored' | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  const continuation = Continuation.safeParse(value);
  if (continuation.success) return continuation.data.cascade;
  const event = CollectionChanged.safeParse(value);
  if (!event.success) return undefined;
  if (!startsCascade(event.data.detail)) return 'ignored';
  return { collectionId: event.data.detail.id, actor: event.data.detail.actor };
}

/**
 * One SQS batch: one cascade per collection however many of its messages arrived (the earliest
 * start wins: a new change restarts from the first page, which covers any continuation). A
 * cascade that fails is reported back (partial batch response) so SQS redelivers its messages
 * and, after five receives, moves them to the dead-letter queue.
 */
export async function handleCascadeMessages(
  deps: CascadeDeps,
  event: Pick<SQSEvent, 'Records'>,
): Promise<SQSBatchResponse> {
  const jobs = new Map<string, { job: CascadeJob; messageIds: string[] }>();
  for (const record of event.Records) {
    const job = jobOf(record.body);
    if (job === undefined) {
      deps.logger.warn('Ignoring a message that is not a collection change or continuation', {
        messageId: record.messageId,
      });
      continue;
    }
    if (job === 'ignored') continue;
    const known = jobs.get(job.collectionId);
    if (known === undefined) {
      jobs.set(job.collectionId, { job, messageIds: [record.messageId] });
      continue;
    }
    known.messageIds.push(record.messageId);
    const earlier =
      job.after === undefined || (known.job.after !== undefined && job.after < known.job.after);
    if (earlier) known.job = job;
  }

  const failed: string[] = [];
  for (const { job, messageIds } of jobs.values()) {
    try {
      const outcome = await cascadeCollection(deps, job);
      if (!outcome.done) {
        await deps.continueLater({
          collectionId: job.collectionId,
          actor: job.actor,
          after: outcome.next,
        });
      }
      deps.logger.info('Collection cascade', { collectionId: job.collectionId, ...outcome });
    } catch (error) {
      deps.logger.error('Collection cascade failed; it will be retried', {
        collectionId: job.collectionId,
        error,
      });
      failed.push(...messageIds);
    }
  }
  return { batchItemFailures: failed.map((id) => ({ itemIdentifier: id })) };
}
