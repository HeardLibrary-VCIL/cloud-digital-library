# 0044. Publish works and change collection membership in bulk, and at the end of ingest

- **Status:** Accepted
- **Date:** 2026-11-05
- **Deciders:** project lead ("why should we do bulk publish and collection membership? ... okay
  lets do it now", after the 100k load test); core team (endpoints, paging, events, the finalize
  rule)
- **Slice:** after S11b (load-test follow-up)

## Context

Until now the only way to publish a work or add it to a collection was one Admin API request
per work (`PATCH /works/{id}` with If-Match, `PUT /collections/{id}/works/{workId}`), each a Data
API transaction that writes the row, a revision (works), rebuilds the work's search document and
appends an outbox event (ADR 0020).

The 100k load test on demo (an internal report) showed what that costs at
scale:

- Processing finished at 21:27Z; publishing (GET + PATCH, then a dedicated PATCH-only publisher)
  and membership ran until 01:36Z: about 4 h at 7-10 works/s.
- The clients competed with the admin portal for the stage throttle (429s at 20 rps; ADR 0019,
  P3.9 of the report).
- A client's 60-minute Cognito token expired mid-run (~258 requests answered 401).
- A restarted client re-walked works it had already published.

## Decision

### Bulk endpoints

Four Admin API operations (editor role, like the single-work writes):

| Operation                             | Effect on each selected work                      |
| ------------------------------------- | ------------------------------------------------- |
| `POST /works/publish`                 | `published = true` unless it already is           |
| `POST /works/unpublish`               | `published = false` unless it already is          |
| `POST /collections/{id}/add-works`    | added after the last member unless it is a member |
| `POST /collections/{id}/remove-works` | removed if it is a member                         |

The body selects the works: `{ "workIds": [...] }` (1 to `MAX_BULK_WORK_IDS` = 5,000) or
`{ "batchId": "..." }` (every work the batch's rows created, `ingest_rows.work_id`), plus an
optional `cursor`. The answer is `{ matched, changed, missing, nextCursor }`: works the request
reached, how many it changed (the rest already were as asked), requested ids that are no works,
and where to continue. A client sends the same body with `cursor = nextCursor` until it is null.

- **Paging.** Works are taken in id order, `BULK_PAGE_SIZE` (500, as the cascade's
  `CASCADE_PAGE_SIZE`) per transaction (`packages/db/src/bulk.ts`). A request runs pages until
  the selection is done or `BULK_TIME_BUDGET_MS` (15 s) has passed, then returns the last work
  id as the cursor (base64url, as list cursors). The function has 29 s and API Gateway 30 s.
- **Set-based pages, within Data API limits.** A publish page is two statements. One statement
  with data-modifying CTEs locks the page's works in id order (`FOR NO KEY UPDATE`), updates
  them, inserts their revisions and their outbox rows. Then `rebuild_work_document` runs over
  the changed ids. The revision snapshot is built in SQL (`revisionSnapshotSql`, generated from
  the drizzle columns, tested equal to `revisionSnapshot`). So no work row or MODS record comes
  back through the 1 MiB response limit, and ids travel as JSON (no array binds). A membership
  page is the same shape: lock the collection, insert or delete with the events in one
  statement, rebuild.
- **Events: one per changed work, the ones the single writes emit.** `work.changed updated`
  with `fields: ["published"]`, `collection.changed member-added` / `member-removed` with
  `workId` and the collection's version. No consumer changes:
  - the cascade ignores both;
  - the invalidator maps them to the same paths, and past 15 paths a batch invalidates
    `/api/v1/*` once (ADR 0042);
  - the embedder only reads `file-set-added`.

  A bulk run produces events far faster than per-work requests did. The relay drains them, a
  hundred per lease, after the request's nudge. The invalidator's SQS batches fill to 100, so a
  100k run costs about 1,000 wildcard invalidations (the per-work clients, with 5 s windows,
  cost more).

- **Idempotent and resumable.** A work already in the requested state gets no version,
  revision, document rebuild or event. A replay, a retry after a timeout or a restart without
  the cursor changes nothing it already changed and only re-reads ids.
- **Optimistic concurrency.** Bulk operations take no If-Match. Each sets one field (or one
  membership) to a value, and every work it changes gets a new version, so its ETag changes. An
  editor holding an earlier read then gets 412 on PATCH and reads again: there is no lost update.
  Unchanged works keep their version. Concurrent single writes and pages serialize on the row
  locks; pages lock in id order.

### Completion options at approval

`POST /batches/{id}/approve` takes an optional body: `{ "publishOnCompletion": true,
"collectionId": "..." }`, stored on the batch (`ingest_batches.publish_on_completion`,
`collection_id` → `collections` with `ON DELETE SET NULL`; migration 0016) and returned on every
batch read.

- The ingest finalize step applies them, not a client. `finalizeFileSet` locks the work row
  (`FOR NO KEY UPDATE`). When none of the work's file sets is left incomplete, in the same
  transaction it publishes the work (version, revision, `work.changed updated` with
  `fields: ["published"]`) and adds it after the collection's last member
  (`collection.changed member-added`), then rebuilds the document once.
- **Exactly once under concurrency.** Of two file sets of one work finalized at once, the second
  to take the work's lock sees the first committed (READ COMMITTED), so exactly one of them
  completes the work.
- **Failed files.** A work with a failed file set is neither published nor added. Staff can
  fix it, or publish the batch's works with `POST /works/publish {batchId}`.
- **Collection deleted.** A collection deleted after approval clears the option; finalize then
  skips it.
- **Approving again.** Approving again at the new version stays a no-op, with the same options
  or none. Naming other options than the approval recorded is a 409. A collection that does not
  exist is a 422 (`invalid-reference`).

Publishing a work as its files finish spreads the writes over processing. This is the load
report's option C: no publishing tail after the last file set.

### Staff UI

- **Works list (table view).** Editors get a checkbox per row and a select-all for the page.
  Ticked works get Publish, Unpublish and Add to collection….
- **Batch screen.** The approve dialog takes "Publish it" and "Add it to a collection" for each
  work. The summary shows the options. A finished batch offers the same three actions for all
  its works.
- **One action, many requests.** The UI follows `nextCursor` itself (`useBulkWorks`), so a batch
  of any size is one click.

## Alternatives considered

- **A `published` column in the sheet.** Per-row control, but a sheet change, and it publishes
  at creation, before any file is processed.
- **Publish all at `finishProcessing`.** One statement over a 100k-row batch is far past the
  Data API's transaction limits. Paging it in the finish step adds a long tail after the last
  file. Per-work completion spreads the same writes over processing.
- **One `bulk.changed` event per page.** Fewer rows, but every consumer would have to learn it,
  and replays would no longer map one-to-one onto works. The per-work events are already
  handled.
- **Bulk with per-work versions (If-Match per id).** Makes a selection fail for any concurrent
  edit, for a one-field change that cannot lose one.
- **Filter selections (`f.*` of `GET /works`).** Useful later; ids and batches cover the
  load-test and ingest cases.

## Consequences

- 100k works can be published and collected in minutes, in a few hundred Admin API requests or
  none at all (completion options), so the portal no longer competes with publishing for the
  stage throttle.
- Bulk-produced events reach the relay faster. The outbox age alarm (15 minutes) is the guard
  if the relay cannot keep up.
- The works list can only select the current page; selecting every match of a search would need
  filter selections.
