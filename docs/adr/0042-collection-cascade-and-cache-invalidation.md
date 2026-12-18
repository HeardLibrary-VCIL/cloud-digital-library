# 0042. Cascade collection changes to member documents and invalidate stale CloudFront answers

- **Status:** Accepted
- **Date:** 2026-11-03
- **Deciders:** project lead (S11b approved: "yes go and build"; build plan row S11, "rename
  collection -> search and manifests updated within 60 s; Aurora still auto-pauses when idle");
  core team (fan-out rules, paging, path rules, the inline fast path)
- **Slice:** S11b

## Context

S11a put every outbox row on the stage bus `cdl-<stage>` as `work.changed` or
`collection.changed` (source `cdl.db`, `fields` on updates; ADR 0039). Two things were still
missing:

- **Member documents.** A work's search document lists the published, public collections it
  belongs to: their titles at weight C, `facet_collections` and `doc.collections`
  (`rebuild_work_document`, migration 0008). So a collection's rename, slug change, publish,
  unpublish, visibility change or delete changes every member's document.
  - `packages/db/src/collections.ts` rebuilt them in the write's own transaction, but only up to
    `MAX_INLINE_FANOUT` (500) members. A larger collection stayed stale until each member was
    edited.
  - Even below 500 the inline rebuild races concurrent membership changes. Under READ COMMITTED,
    a work added while a rename commits can keep the old title.
- **Edge caches.** CloudFront caches the Public API by its `Cache-Control`:
  - search, work and collection reads: 60 s;
  - IIIF manifests and collections: 5 minutes. A manifest names its collections (`partOf`, with
    titles), and an IIIF collection lists its members' labels and thumbnails;
  - image tiles: a year.

  A rename therefore left manifests stale for up to 5 minutes, beyond the 60 s target.

The designs came from two internal reports: the vector-search report, §3.4 (cascade), and the
search-and-AI report, §4 (invalidator). Where the code has moved on since, this ADR follows
the code; the deviations are listed below.

## Decision

### The collection cascade (`cdl-<stage>-collection-cascade`, Api stack)

- **Trigger.** A bus rule sends `collection.changed` to an encrypted SQS queue (dead letters
  after five receives, alarm on the DLQ) when the change is `deleted`, or `updated` with `fields`
  naming `title`, `slug`, `published` or `visibility` (EventBridge `$or`). The handler applies the
  same test (`startsCascade`) and ignores everything else, such as `description`, `featured`,
  `representativeWorkId` and `member-*`. Membership changes already rebuild their one work in
  their own transaction.
- **Which documents.** Every member's (`collection_works`), plus every document that still lists
  the collection (`facet_collections @>`, GIN-indexed: after a delete the memberships are gone).
  Members are rebuilt even when the write already rebuilt them inline, and even when the
  collection is now unlisted. Their `document-rebuilt` events are what invalidates their cached
  manifests and search. The first demo run showed this: with the narrower rule, an unpublish
  emitted nothing, and manifests stayed stale for 4 minutes. Both sets are read when each page
  runs, so a replayed, duplicated or late event converges on the current state.
- **Paging.** 500 documents per transaction (`rebuildCollectionDocumentsPage` in `@cdl/db`),
  keyset by work id. Each page:
  1. selects the page;
  2. rebuilds it (`rebuild_work_document` over a JSON id list: the Data API binds no arrays);
  3. appends one `work.changed` with `change: document-rebuilt` per work (`appendOutboxEvents`),
     carrying the work's current version (not bumped), the actor of the collection change and
     `collectionId`.

  Work-id order means concurrent cascades and inline rebuilds lock documents in the same order.

- **Relay nudge.** After the first page, then at most every 10 s, then once at the end. A large
  cascade's events flow while it runs, without one `Invoke` per page.
- **Long cascades.** The function has 2 minutes and stops starting pages 30 s before the end.
  The rest goes back on its own queue as a continuation message (`{ cascade: { collectionId,
actor, after } }`), which is covered by the same DLQ. Roughly 10,000 documents fit in one
  invocation.
- **Batches.** One cascade per collection per SQS batch, from the earliest start among its
  messages: a fresh event restarts from the first page, which covers any continuation. A failed
  cascade reports all its messages back (partial batch response). Batch size 10, at most 2
  concurrent batches, 512 MB.
- **Permissions.** Data API, its own queue (consume and send), and the relay nudge by literal
  ARN.

### The inline fast path stays

`MAX_INLINE_FANOUT` stays. A rename or publish of a collection with up to 500 members is visible
in the curator's next search and on the public site as soon as the write returns, with no
dependency on the relay, the bus or a queue, and that covers most collections. The cascade now
runs for every fan-out change regardless of size:

- it covers collections over 500 members;
- it repairs the concurrent-membership race above;
- it gives every rebuilt member the same `document-rebuilt` signal, which the invalidator needs
  for manifests.

The cost is a second rebuild of at most 500 documents per rename (milliseconds each), which is
idempotent. Removing the inline path would have saved that, but every collection change would
then be stale until the cascade finished, and `collection-fanout.test.ts` documents the
immediate behaviour curators rely on.

The only change to a writer is ordering: the inline member lists are now read in work-id order,
like the cascade's pages, so the two never lock documents in opposite orders (deadlocks).

### The CloudFront invalidator (`cdl-<stage>-cache-invalidator`, Edge stack)

- **Where it runs.** In the Edge stack, beside the distribution it invalidates, with
  `cloudfront:CreateInvalidation` on that one distribution (`grantCreateInvalidation`). It has no
  database access, so it can never wake Aurora.
- **Trigger.** A bus rule sends `work.changed` and `collection.changed` events whose change is
  `updated`, `deleted`, `document-rebuilt` or `member-*` to its queue (DLQ after five receives,
  alarm). Batches hold up to 100 messages and wait up to 5 s; at most 2 run at once. CloudFront
  allows 15 wildcard invalidations in progress per distribution.
- **Paths.** All are under `/api/v1`; `*` is only ever at the end.

  | Event                                                  | Paths                                                                                                                                                              |
  | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | work `updated`, `deleted`                              | `/works/{id}`, `/iiif/manifests/{id}`; `/iiif/collections/*` when the work's IIIF listing changed (`mods`, `published`, `visibility`, `fileSetOrder`, or a delete) |
  | work `document-rebuilt`                                | `/works/{id}`, `/iiif/manifests/{id}` (`partOf`), `/search*` (rebuilt after its collection's commit, so search may have cached the old result)                     |
  | collection `updated`, `member-moved`                   | `/collections*` (list and reads), `/iiif/collections/{id}`                                                                                                         |
  | collection `deleted`                                   | the same, plus `/works/*`, `/iiif/manifests/*` and `/search*`: the memberships went with the row, so its former members cannot be named                            |
  | collection `member-added`, `member-removed`            | the same, plus the work's `/works/{id}` and `/iiif/manifests/{id}`                                                                                                 |
  | work `created`, `file-set-added`; collection `created` | none                                                                                                                                                               |

  New works, file sets and collections had nothing public cached that their TTLs do not cover.
  Tiles are never invalidated: a complete file set is never rewritten (re-processing returns
  `changed: false`), and a new master is a new file set with new tile URLs.

- **One invalidation per batch.**
  - Paths are deduplicated, and exact paths a wildcard of the batch covers are dropped.
  - Past 15 paths, the batch invalidates `/api/v1/*`, a single path. A bulk change (a large
    cascade, a CSV re-import) therefore costs one path per batch, not one per work.
  - `CallerReference` is a hash of the batch's outbox ids, so a redelivered batch is not
    invalidated twice. `InvalidationBatchAlreadyExists` (the same events under changed rules)
    counts as done.
  - Too many invalidations in progress (a burst during a large cascade) is retried within the
    invocation after 2, 4 and 8 s. Anything else CloudFront refuses, or a fourth refusal, reports
    the whole batch back to SQS.
- **Batching latency.** The 5 s batching window keeps bulk changes to a few invalidations. On a
  quiet queue, though, Lambda may wait up to 20 s before it invokes, whatever the window is set
  to (AWS's documented SQS behaviour). On demo the invalidator ran about 21 s after the relay
  published. That is the largest step in an edit's path, and it still lands within the 60 s
  target.

### Rename, end to end

1. Commit; members of a collection with up to 500 are rebuilt inline.
2. The relay is nudged.
3. `collection.changed` reaches the cascade and the invalidator, which invalidates
   `/collections*` and `/iiif/collections/{id}`.
4. The cascade rebuilds the members and appends `document-rebuilt` events.
5. The relay is nudged again.
6. The invalidator invalidates the members' manifests and reads, and search.

Every step is event-driven, and each normally takes seconds. Search cached before the rebuild
either expires within 60 s (inline) or is invalidated after it (cascade).

### Live on demo (2026-11-03)

Test collection: Colorado in Photochrom (12 members, so also rebuilt inline). Before each step
the edge caches were warmed with the old answers: a manifest `Hit from cloudfront`, and a
search for the new word.

| Step                      | Search           | Member manifest (`partOf`) |
| ------------------------- | ---------------- | -------------------------- |
| Rename (title + new word) | 28.4 s           | ≤ 28.4 s                   |
| Unpublish                 | 26.3 s           | ≤ 26.3 s                   |
| Publish again             | at once (inline) | 24.3 s                     |
| Title restored            | —                | 24.3 s                     |

- The first build (18a2c4d) missed on unpublish: 61 s for search and 240 s for the manifest. The
  cascade emitted no events after the inline rebuild; this was fixed before the run above.
- In the logs, the relay published about 3 s after the commit, and the cascade rebuilt the 12
  documents about 2 s later. The invalidator ran about 21 s after that (the SQS batching latency
  above).
- The collection was restored to its title and published state.
- Aurora (`cdl-demo-aurora`, auto-pause after 3,600 s) reached 0 ACU at 15:59 UTC, about
  63 minutes after the last request at 14:56 UTC. Nothing woke it in between.
- Not exercised live: a collection over 500 members. Demo's largest has 233; PGlite covers 1,200
  members in pages of 500.

### Aurora still auto-pauses

Nothing polls the database:

- SQS event sources long-poll SQS, not Aurora;
- the invalidator never connects;
- the cascade connects only when a collection change arrived, seconds after a write, while Aurora
  is awake anyway.

## Deviations from the reports

- **Members for an update (§3.4).** As §3.4 says, `collection_works ∪ facet` on every cascade.
  A first version added `collection_works` only while the collection was listed. The demo check
  showed why that fails: an inline-rebuilt unpublish then signalled no member at all.
- **Deletes.** After an inline-rebuilt delete, neither memberships nor documents name the former
  members, so the invalidator clears the work, manifest and search paths by wildcard on
  `collection.changed deleted`.
- **Deduplication.** The reports say consumers dedupe on `outboxId`. The cascade keeps no dedupe
  table, which would be a schema change for no gain. It is idempotent by reading current rows; a
  replay rebuilds again and appends `document-rebuilt` events again. Their only effect is another
  invalidation. The invalidator dedupes through `CallerReference`.
- **Invalidator paths (search-ai §4).** The report invalidated `/api/v1/collections/{id}*` and
  `/api/v1/iiif/collections/{id}*` on collection events, and manifests and tiles on
  `file-set-added`. Manifests name their collections, so members' manifests (from
  `document-rebuilt`) and search are invalidated too. `file-set-added` and tiles are not
  (above). A cap bounds each batch.
- **Function sizes.** The build plan sized the "cascade-worker · invalidator" at 512 MB and
  1 minute. The cascade is 512 MB and 2 minutes, and continues on its queue; the invalidator is
  256 MB and 30 s.
- **The invalidator's stack.** It lives in the Edge stack, not the Api stack (plan §6.2 lists
  "outbox relay and workers" in Api). That is where the distribution is, so no cross-stack
  reference or cycle is needed.
- **ADR 0039's "no writer changes again".** It holds except for the member-list ordering above
  and the new `WorkChange` value `document-rebuilt` (with `collectionId`), both in `@cdl/db`.
- **The cascade rule needs `fields`.** It matches only events that have them; every relayed row
  has had them since S11a. The handler would also accept an `updated` event without them.

## Alternatives considered

- **Remove the inline fan-out.** Constant-time writes, but every collection change would be
  stale until the cascade ran, and the race fix and uniform events do not need it removed.
- **Rebuild everything inline, unbounded.** A 10,000-member rename would hold one long
  transaction past the Data API's limits; this is what the build plan's cascade exists to avoid.
- **Rely on the TTLs, no invalidation.** Manifests would stay stale for up to 5 minutes after a
  rename, which misses the 60 s target.
- **An invalidator that reads memberships** to target IIIF collections exactly. It needs database
  access and a statement per batch to save one wildcard path; the wildcard is cheaper.
- **Invalidate every path exactly.** A 10,000-member cascade would mean 20,000 paths (about $100
  past the free tier); the cap makes it one.

## Consequences

- **Cost.**
  - CloudFront invalidation: the first 1,000 paths a month are free, then $0.005 a path. A work
    edit costs 2–3 paths, a collection edit 2, a rename of a small collection about 3 + 2 per
    member (at most 15 a batch), and any bulk change 1 per batch.
  - EventBridge: `document-rebuilt` events cost $1 a million (a 10,000-member rename is about
    $0.01).
  - SQS and Lambda: cents. The pollers' long polls are SQS requests.
- **Monitoring.** A stale member document after a failed cascade shows on the cascade DLQ alarm.
  A failed invalidation shows on the invalidator's; its answers then expire with their TTL.
- **Interfaces.** Consumers of `work.changed` see a new change value, `document-rebuilt`: the
  embedder ignores it, since content vectors do not depend on membership. Future indexers get one
  per-work signal for collection changes.
- **Remaining checks.** A collection over 500 members on a stage. That needs data demo does not
  have.
