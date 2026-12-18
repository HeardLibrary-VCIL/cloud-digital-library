import { sql } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import { outbox, type MediaKind } from './schema.js';
import { jsonValue } from './search.js';

/**
 * Events written to the transactional outbox in the same transaction as the change (build plan
 * §6.5 write rule, ADR 0020). S11's relay publishes them to the stage's EventBridge bus with
 * the event type as `detail-type` and the payload as `detail`.
 */

/**
 * `file-set-added`: ingest finished one of the work's file sets (ADR 0025). `document-rebuilt`:
 * the collection cascade (S11b, ADR 0042) rebuilt the work's search document after a change to
 * a collection it is (or was) listed in; the work itself did not change. `transcript-updated`:
 * the transcription workflow stored a transcript of one of its file sets (its windows, no
 * speech, or a failure); the work's record did not change.
 */
export const WORK_CHANGES = [
  'created',
  'updated',
  'deleted',
  'file-set-added',
  'document-rebuilt',
  'transcript-updated',
] as const;
export type WorkChange = (typeof WORK_CHANGES)[number];

export const COLLECTION_CHANGES = [
  'created',
  'updated',
  'deleted',
  'member-added',
  'member-moved',
  'member-removed',
] as const;
export type CollectionChange = (typeof COLLECTION_CHANGES)[number];

export interface WorkChangedEvent {
  readonly eventType: 'work.changed';
  readonly id: string;
  /** Version after the change; for `deleted`, the version that was deleted. */
  readonly version: number;
  readonly change: WorkChange;
  readonly actor: string;
  /** The file set, for `file-set-added` and `transcript-updated`. */
  readonly fileSetId?: string;
  /** For `transcript-updated`: the transcript (`media_transcripts`). */
  readonly transcriptId?: string;
  /** For `file-set-added`: what the file set holds, and the batch that ingested it. */
  readonly mediaKind?: MediaKind;
  readonly batchId?: string;
  /** For `updated`: what the write changed (`WorkChanges` keys, or `fileSetOrder`). */
  readonly fields?: readonly string[];
  /** For `document-rebuilt`: the collection whose change rebuilt the document. */
  readonly collectionId?: string;
}

export interface CollectionChangedEvent {
  readonly eventType: 'collection.changed';
  readonly id: string;
  readonly version: number;
  readonly change: CollectionChange;
  readonly actor: string;
  /** The member work, for the `member-*` changes. */
  readonly workId?: string;
  /** For `updated`: the `CollectionChanges` keys the write set. */
  readonly fields?: readonly string[];
}

export type OutboxEvent = WorkChangedEvent | CollectionChangedEvent;

export type OutboxRow = typeof outbox.$inferSelect;

const AGGREGATES = { 'work.changed': 'work', 'collection.changed': 'collection' } as const;

function outboxRow(event: OutboxEvent) {
  const { eventType, ...payload } = event;
  return {
    aggregate: AGGREGATES[eventType],
    aggregateId: event.id,
    aggregateVersion: event.version,
    eventType,
    payload,
  };
}

/** Appends one event; call it inside the transaction that made the change. */
export async function appendOutbox(tx: Executor, event: OutboxEvent): Promise<void> {
  await tx.insert(outbox).values(outboxRow(event));
}

/** Appends several events in one statement (batch ingest creates works in chunks). */
export async function appendOutboxEvents(
  tx: Executor,
  events: readonly OutboxEvent[],
): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(outbox).values(events.map(outboxRow));
}

/** The keys of a change set that carry a value: what an `updated` event says changed. */
export function changedFields(changes: object): string[] {
  return Object.entries(changes)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key)
    .sort();
}

/*
 * The relay's side of the outbox (S11a, ADR 0039). Rows are leased with one statement each
 * (`FOR UPDATE SKIP LOCKED`, so a nudged run and the daily sweep never take the same row) and
 * settled one by one after publishing. Every statement stands alone: Data API transactions end
 * after three idle minutes, and a lease needs no transaction to stay safe.
 */

/** A claimed row that has not settled within this many seconds may be claimed again. */
export const OUTBOX_LEASE_SECONDS = 300;
/** A row the bus rejected may be claimed again after this many seconds. */
export const OUTBOX_RETRY_SECONDS = 60;
/** Rows that failed to publish this many times stay pending (and keep the age alarm red). */
export const OUTBOX_MAX_ATTEMPTS = 10;
/** Published rows are kept this long for replays, then deleted by the daily sweep. */
export const OUTBOX_RETENTION_DAYS = 30;

/** An outbox row as the relay publishes it. */
export interface ClaimedOutboxEvent {
  readonly id: number;
  readonly aggregate: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number | null;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  /** When the change committed (ISO 8601). */
  readonly createdAt: string;
  /** Publishing attempts including this one. */
  readonly attempts: number;
}

interface ClaimedRow {
  /** int8: a number through the Data API, a string or bigint through some drivers. */
  id: number | string | bigint;
  aggregate: string;
  aggregate_id: string;
  aggregate_version: number | null;
  event_type: string;
  payload: unknown;
  /** ISO 8601 in UTC, formatted in SQL (the Data API returns timestamps without a zone). */
  created_at: string;
  attempts: number;
}

/**
 * Leases up to `limit` pending rows, oldest first: rows never claimed, or claimed more than
 * `OUTBOX_LEASE_SECONDS` ago by a run that did not settle them, with fewer than
 * `OUTBOX_MAX_ATTEMPTS` attempts.
 */
export async function claimOutboxEvents(
  db: Executor,
  limit: number,
): Promise<ClaimedOutboxEvent[]> {
  const rows = rowsOf<ClaimedRow>(
    await db.execute(sql`
      update outbox set claimed_at = now(), attempts = attempts + 1
      where id in (
        select id from outbox
        where done_at is null
          and attempts < ${OUTBOX_MAX_ATTEMPTS}
          and (claimed_at is null or claimed_at < now() - make_interval(secs => ${OUTBOX_LEASE_SECONDS}))
        order by id
        limit ${limit}
        for update skip locked
      )
      returning id, aggregate, aggregate_id, aggregate_version, event_type, payload, attempts,
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at`),
  );
  return rows
    .map((row) => ({
      id: Number(row.id),
      aggregate: row.aggregate,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      eventType: row.event_type,
      payload: jsonValue(row.payload) as Record<string, unknown>,
      createdAt: row.created_at,
      attempts: row.attempts,
    }))
    .sort((a, b) => a.id - b.id);
}

export interface OutboxSettlement {
  /** Rows the bus accepted. */
  readonly published: readonly number[];
  /**
   * Rows it rejected, with the reason kept in `last_error`: their lease is shortened so they can
   * be claimed again after `OUTBOX_RETRY_SECONDS`, not at once by the same run.
   */
  readonly failed: readonly { readonly id: number; readonly error: string }[];
}

/** Marks published rows done and schedules failed ones (ids travel as JSON: no array binds). */
export async function settleOutboxEvents(db: Executor, settlement: OutboxSettlement) {
  if (settlement.published.length > 0) {
    await db.execute(sql`
      update outbox set done_at = now(), last_error = null
      where id in (select jsonb_array_elements_text(${JSON.stringify(settlement.published)}::jsonb)::bigint)`);
  }
  if (settlement.failed.length > 0) {
    await db.execute(sql`
      update outbox as o
      set claimed_at = now() - make_interval(secs => ${OUTBOX_LEASE_SECONDS - OUTBOX_RETRY_SECONDS}),
        last_error = left(f.error, 2000)
      from jsonb_to_recordset(${JSON.stringify(settlement.failed)}::jsonb) as f(id bigint, error text)
      where o.id = f.id and o.done_at is null`);
  }
}

export interface OutboxBacklog {
  /** Rows not yet published. */
  readonly pending: number;
  /** Seconds since the oldest unpublished change committed; null when none is pending. */
  readonly oldestPendingSeconds: number | null;
  /** Pending rows that used up `OUTBOX_MAX_ATTEMPTS` and are no longer claimed. */
  readonly exhausted: number;
}

export async function outboxBacklog(db: Executor): Promise<OutboxBacklog> {
  const [row] = rowsOf<{ pending: number; oldest: number | null; exhausted: number }>(
    await db.execute(sql`
      select count(*)::int as pending,
        extract(epoch from now() - min(created_at))::float8 as oldest,
        (count(*) filter (where attempts >= ${OUTBOX_MAX_ATTEMPTS}))::int as exhausted
      from outbox where done_at is null`),
  );
  return {
    pending: row?.pending ?? 0,
    oldestPendingSeconds:
      row?.oldest === null || row?.oldest === undefined ? null : Math.round(row.oldest),
    exhausted: row?.exhausted ?? 0,
  };
}

/** Deletes rows published more than `days` days ago; returns how many. */
export async function pruneOutbox(db: Executor, days = OUTBOX_RETENTION_DAYS): Promise<number> {
  // Counted in SQL: a month of rows must not come back through the Data API's 1 MiB responses.
  // Seconds, not days: the Data API binds numbers as bigint, which make_interval's integer
  // `days` does not accept (its double `secs` does).
  const [row] = rowsOf<{ n: number }>(
    await db.execute(sql`
      with deleted as (
        delete from outbox where done_at < now() - make_interval(secs => ${days * 86_400})
        returning 1
      )
      select count(*)::int as n from deleted`),
  );
  return row?.n ?? 0;
}
