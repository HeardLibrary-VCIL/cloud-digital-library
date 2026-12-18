# 0020. Write path: one transaction with revision, SQL document rebuild and outbox event

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §4, §6.5; slice S4)
- **Slice:** S4

## Context

The plan's write rule (§6.5) is one Data API transaction per write: version-guarded update,
`work_revisions` snapshot, `rebuild_work_document($id)`, outbox insert, commit. It leaves open
where the rule lives, what the document and events contain, how EDTF dates reach the year
facets, and which changes rebuild documents synchronously. S5b (finalize), S9 (CSV re-import)
and S11 (cascades) write works too, so the rule must be reusable.

## Decision

- **The rule lives in `@cdl/db` repositories** (`createWork`, `updateWork`, `deleteWork`, the
  collection functions), each one `db.transaction(...)`. They throw `NotFoundError`,
  `PreconditionFailedError` (with the current version), `ConflictError` (unique) and
  `InvalidReferenceError` (foreign key), recognised from PGlite and Data API errors alike;
  APIs map them to 404/412/409/422. Callers validate records against the MODS profile first.
- **Revisions** snapshot the work row as the API shows it (camelCase, ISO timestamps) for every
  version, written by the same transaction; `createdBy` is the Cognito username.
- **`rebuild_work_document(uuid)` is a SQL function** (migration 0003, `CREATE OR REPLACE` in
  later migrations to tune it). It upserts `work_documents`: `doc` (id, accession number,
  display title, type, behavior, visibility, published, representative file set, years,
  collections, MODS, version), the weighted `search` vector (A: titles and accession number; B:
  names, subjects, genres; C: abstracts, notes, physical description, origin, identifiers,
  related items, collection titles), sorted distinct facet arrays, the year range and
  `is_public = published AND visibility = 'public'`. Only **published, public** collections
  appear in a document; `facet_collections` holds their ids.
- **Year ranges are computed once, in TypeScript**: the repository stores
  `recordYearRange(mods)` (`@cdl/domain`, the union of `dateCreated` and `dateIssued`, `null`
  for an open end) in the new `works.year_start/year_end` columns (migration 0002), and the SQL
  function copies them. EDTF parsing stays in one place.
- **Outbox events** (relayed to EventBridge by S11, `detail-type` = event type): `work.changed`
  with `change` `created | updated | deleted`, and `collection.changed` with `created | updated
| deleted | member-added | member-moved | member-removed`. The payload is
  `{ id, version, change, actor }` plus `workId` for membership changes.
- **Synchronous vs. cascaded rebuilds.** A work write and a membership change rebuild that one
  work's document in the transaction. Changes that fan out to every member (collection rename,
  publish, visibility, delete) only append their event; S11's cascade worker rebuilds the
  members (`select rebuild_work_document(work_id) from collection_works where ...`), as the plan
  requires. Until S11, member documents keep the previous collection title or publication.
- **Deletes are hard deletes** (admin only, `If-Match`): file sets, revisions, the document and
  memberships cascade; the `deleted` event is the tombstone for S10/S11 (OAI `deletedRecord`
  gets its own ADR in S10). Membership is not part of the collection row, so it does not bump
  the collection's version.

## Alternatives considered

- **Building the document in TypeScript** — one code path with the domain library, but every
  cascade becomes N round trips over the Data API instead of one set-based statement.
- **EDTF parsing in SQL** — a second parser to keep in step with `@cdl/domain` (levels 0/1,
  unspecified digits, seasons, long years); precomputed columns cost two integers per work.
- **Rebuilding member documents synchronously on collection changes** — unbounded transactions
  for large collections; the plan routes fan-out through the outbox.
- **Soft deletes** — every query would need a filter, and nothing needs undelete yet.

## Consequences

- Every new writer of works (S5b finalize, S9 re-import) calls these repositories and gets
  revisions, documents and events for free.
- S6 owns search tuning: it may change weights, facets or the document shape with a migration
  that replaces the function, then rebuild every document.
- Deleting a work loses its history; revisit (soft delete or archived revisions) if CU needs
  an audit trail of deleted records.
