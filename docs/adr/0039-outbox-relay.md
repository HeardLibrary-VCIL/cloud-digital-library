# 0039. Relay the outbox to the stage bus on commit nudges and a daily sweep

- **Status:** Accepted
- **Date:** 2026-10-27
- **Deciders:** project lead (vector-search board, 2026-10-27: "I want to get the outbox, relay, and
  content embedder working"; build plan §4a "commit nudge plus a daily sweep"); core team (leases,
  settlement, retries, metrics)
- **Slice:** S11a

## Context

Every write already appends its event to `outbox` in its own transaction (ADR 0020): works,
collections, memberships, batch ingest, finalized file sets and CSV re-imports. Nothing read the
table. Consumers are coming: the content embedder (ADR 0040), then the S11b cascades and
CloudFront invalidation. Constraints:

- Aurora Serverless v2 must keep auto-pausing (build plan §6.12), so no poller and no logical
  replication. A per-minute schedule alone would cost about $44 a month at 0.5 ACU.
- Lambdas reach Aurora through the Data API. Its transactions end after three idle minutes, it
  binds no arrays, and responses stop at 1 MiB.
- EventBridge is at least once and unordered. `PutEvents` takes ten entries and can fail entry
  by entry (`FailedEntryCount`).
- `version` is not unique per event: `file-set-added` and the collection `member-*` events reuse
  the current version (the vector-search scout, §3.2).

## Decision

- **One relay function**, `cdl-<stage>-outbox-relay` (`packages/events`). It is 512 MB with a
  1-minute timeout and reserved concurrency 2. Each run loops:
  1. **Lease** up to 100 rows in one statement: `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP
LOCKED LIMIT n) RETURNING …`. A row is claimable if it has never been claimed, or its lease
     is older than 5 minutes, and it has fewer than 10 attempts.
  2. **Publish** each row as one event on `cdl-<stage>`, ten per `PutEvents` call:
     - `Source: cdl.db`;
     - `DetailType` = `work.changed` or `collection.changed`;
     - `Detail` = the payload plus `outboxId`, `aggregate` and `occurredAt` (the commit time).
  3. **Settle** each row on its own. Published rows get `done_at`. Rejected rows keep their lease
     with `last_error` and become claimable again after 60 seconds.

  A run stops when a lease comes back empty, or when 20 s are left; then it invokes itself again
  asynchronously. A run that had rejections fails after settling them, so Lambda's own retries,
  about a minute apart, republish them.

- **Triggers.**
  - Writers invoke the relay asynchronously after they commit (`@cdl/events/nudge`; the
    relay's name in `CDL_OUTBOX_RELAY_FUNCTION`, `lambda:InvokeFunction` granted by literal
    ARN). The writers are:
    - the Admin API, after every 2xx/3xx POST, PUT, PATCH or DELETE;
    - `ingest-batch` and `ingest-finalize`;
    - `metadata-jobs`, after an import.

    A failed nudge is logged and never fails the write.

  - A daily rule (`cdl-<stage>-outbox-sweep`, 09:17 UTC) runs `{ sweep: true }`. It deletes rows
    published more than 30 days ago, then reports `OutboxPendingEvents`,
    `OutboxOldestPendingAgeSeconds` and `OutboxExhaustedEvents` (namespace `cdl`, dimension
    `Stage`), then relays.
  - Two alarms watch those metrics: the oldest pending row over 15 minutes, and any exhausted
    row.
- **Payloads gain `fields`** on `updated` events: the change set's keys (`mods`, `published`,
  `visibility`, `title`, …, or `fileSetOrder`). Consumers can then ignore changes they do not
  care about.
- **Consumers own idempotency.** They dedupe on `outboxId`, read current state, and never rely
  on `version` or event order.

## Alternatives considered

- **A poller every minute or hour.** It keeps Aurora awake ($8–44 a month for nothing).
- **CDC / logical replication** (Debezium, DMS, OpenSearch Ingestion). It blocks auto-pause and
  needs an always-on reader.
- **EventBridge Pipes.** It has no RDS or Aurora source.
- **Releasing a rejected row at once.** The same run would retry it in a tight loop and use up
  its ten attempts in seconds.
- **Publishing from the writer after commit, with no table** (dual write). A lost publish is lost
  for good; the outbox exists to prevent exactly that.

## Consequences

- An edit reaches the bus within seconds of its commit. A lost nudge waits for the next write or
  the daily sweep, which the stale-backlog alarm reports.
- Writers pay one asynchronous `Invoke` per write (tens of milliseconds). Ingest nudges once per
  finalized file set; extra nudges beyond the relay's concurrency are throttled and retried by
  Lambda, and find nothing left to do.
- S11b (cascades, invalidation) only adds rules and queues on the bus. No writer changes again.
- Replays: published rows stay 30 days, but backfills (ADR 0040) are the way to bootstrap a new
  consumer. The outbox is not.
