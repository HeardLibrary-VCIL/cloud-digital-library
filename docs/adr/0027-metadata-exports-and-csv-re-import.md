# 0027. Metadata exports and CSV re-import: one async job function, all-or-nothing validation, formula-safe sheets

- **Status:** Accepted
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §6.4–§6.6, §6.10, §6.13; slice S9)
- **Slice:** S9

## Context

S9 adds "CSV + MODS zip export; CSV re-import with per-row errors" (plan §6.13), done when an
export that is edited and imported again updates exactly the edited works, each with a revision,
and a formula-injection test passes. The plan fixes the routes (`POST /exports`, `GET
/exports/{id}`, `POST /metadata-imports`, `GET /metadata-imports/{id}`), the "export/import jobs"
function (async from admin-api, 2 GB, 15 min, Data API and the artifacts bucket) and the write
rule every writer of works follows (ADR 0020). ADR 0012 fixed the CSV mapping and left formula
neutralization, and undoing it on re-import, to S9. Open were: how jobs are tracked and made
idempotent, which works an export contains, what the sheet looks like, what a re-import may
change, how it treats rows, missing columns and works edited since the export, and how large
files stream within Lambda's limits.

## Decision

**One function, two tables of jobs.** `cdl-<stage>-metadata-jobs` (`packages/metadata-jobs`,
2048 MB, 15 minutes, Api stack) runs both kinds of job. The Admin API creates an `exports` or
`metadata_imports` row (migration 0007) and invokes the function asynchronously with `{ kind,
id, version }`, without retries; queued invocations expire after 15 minutes, failures go to the
encrypted `cdl-<stage>-metadata-jobs-dlq` with an alarm. Every status change bumps the row's
version and the job guards each write on the version it holds, so a duplicate delivery of the
same invocation does nothing. A job that has not reported for 16 minutes is dead for certain
and is marked `failed` the next time it is read. Clients poll; the UI does every 2 seconds while
a job runs. A job that would outrun the timeout stops a minute early and records a message
staff can act on ("split it into smaller parts").

**Exports** (`queued → running → completed | failed`, role viewer: an export reads nothing a
viewer cannot read). A selection is any combination of keywords (as `GET /works?q=`), a
collection and up to 1,000 work ids, none meaning every work; at most 100,000 works per export.
Works are read in id order, 50 per Data API call (MODS records travel whole and a response is
capped at 1 MiB), and streamed to the artifacts bucket under
`exports/<id>/cdl-works-<day>-<id end>.<csv|zip>` through S3 multipart uploads of 8 MiB parts
(one PUT for small files), so memory stays flat; the object carries `Content-Disposition:
attachment`. `GET /exports/{id}` of a completed export returns a presigned download URL valid
for 5 minutes (`Cache-Control: no-store`). Exports expire after 30 days. Formats:

- **CSV, the metadata sheet**: `id`, `version`, `accession_number`, then every profile column of
  ADR 0012 in profile order; UTF-8 with a byte-order mark (spreadsheets then read UTF-8), CRLF.
- **MODS zip**: one MODS 3.8 document per work (ADR 0013's serializer), named by its accession
  number made filename-safe (a collision appends the end of the work id), deflated with `fflate`.

**Formula injection** (OWASP CSV injection): a cell that starts with `=`, `+`, `-`, `@`, a tab
or a carriage return, possibly after apostrophes, is exported with one more leading apostrophe;
re-import removes exactly one apostrophe from cells matching that pattern. The rule is a
bijection on trimmed values, which a property test checks, so quoting never alters data that
round-trips, and a cataloger's own `'` is kept.

**Re-import** (`created → validating → invalid | applying → completed | completed_with_errors`,
or `failed`; role editor). `POST /metadata-imports` returns the import and a presigned PUT for
`imports/<id>/sheet.csv` in the ingest bucket (15 minutes, type `text/csv` and the exact size
signed, as ADR 0023's uploads); `POST /metadata-imports/{id}/start` starts the job once. The
sheet is the export sheet, edited; at most 10 MiB and 5,000 rows.

- `id` and `version` are required; `accession_number`, when present, must still be the work's
  (accession numbers are changed in the work editor, where uniqueness is checked). An import
  changes **only the MODS record**; work type, visibility and publication stay editor actions.
- **Absent columns keep their values.** A top-level profile element (`name`, `subject`, …) none
  of whose columns is in the sheet keeps the current value, so a sheet may carry only the
  columns being edited; an element with any column present is replaced as a whole (an empty
  cell clears it). `titleInfo.title` must be present, as ADR 0012 requires.
- **All or nothing before writing.** The job decides every row first: `invalid` (codes
  `required`, `invalid-value`, `work-duplicate`, `work-missing`, `accession-mismatch`,
  `metadata-invalid` with column and repeat, `version-stale`), `unchanged` (the merged record
  equals the current one, compared key-order-insensitively) or `valid`. Sheet problems are
  `sheet-missing`, `sheet-too-large`, `sheet-unreadable`, `sheet-invalid`, `too-many-rows`. Any
  invalid row or sheet problem makes the import `invalid` and nothing changes; every row is
  stored with its errors for `GET /metadata-imports/{id}/rows?status=`.
- **Edits made since the export.** A row whose work has moved past the exported version is
  `unchanged` when the row equals the record at the exported version (from `work_revisions`):
  the cataloger did not touch it and the newer edit stays. Otherwise it is a `version-stale`
  conflict, unless it equals the current record. Untouched rows of a large sheet therefore never
  block an import because someone fixed a typo elsewhere.
- **Writes** go in chunks of 25 works, one transaction each, under the import's version: a
  set-based version-guarded `UPDATE`, revisions, `rebuild_work_document` and `work.changed
updated` events (ADR 0020), as the user who started the import. A work changed between
  validation and its chunk fails its row (`version-stale`) and keeps the other edit; the import
  ends `completed_with_errors`. Chunks already written stay written if a later one fails.

**Permissions.** The jobs function may read `imports/*` of the ingest bucket (with a
prefix-conditioned `ListBucket`, so a missing sheet is "missing", not 403), write and abort
multipart uploads under `exports/*` of the artifacts bucket and use the Data API. The Admin API
may sign PUTs for `imports/*`, GETs for `exports/*` and invoke this one function, all literal
ARNs.

## Alternatives considered

- **Step Functions for exports and imports** — resumable and unbounded, but a state machine,
  roles and logs for jobs that finish in seconds to minutes at CU's scale; 100,000 works export
  in a few minutes, and 5,000-row imports write in about 200 transactions.
- **Synchronous export in the API** — 29 s, 6 MB responses and no streaming; a large selection
  would time out.
- **Applying valid rows and skipping invalid ones** — partial imports are hard to reason about
  and to redo; Meadow's batches are all-or-nothing too (ADR 0023), and fixing a sheet is cheap.
- **Re-importing visibility, work type or accession numbers** — each needs rules of its own
  (publication checks, uniqueness, IIIF behaviour); the editor already does them one by one.
- **Strict version check (every row at its exported version)** — simple, but one edit anywhere
  after a 5,000-row export would block the whole import even when the edited work's row is
  untouched.
- **Absent columns clear their values** — exact, but a sheet trimmed to the columns being edited
  would erase the rest; missing columns are far more often trimmed than meant as "delete".
- **Escaping formulas with a tab or quotes** — tabs disappear on trimming and quoting is
  CSV-level; the apostrophe is what spreadsheets show as text and what OWASP recommends.
- **`@aws-sdk/lib-storage` for multipart uploads** — the Lambda runtime's bundled SDK is not
  guaranteed to include it, and the multipart writer is 80 lines with tests.
- **`archiver` or `yazl` for zips** — Node streams and more dependencies; `fflate` is small,
  pure and synchronous, which suits page-at-a-time writing.

## Consequences

- The plan's E2E (export → edit → re-import updates N works with revisions) runs in unit tests
  on PGlite and against the deployed stage; the batches, exports and imports screens are S9's UI
  (ADR 0028).
- S10 (OAI-PMH) and S11 (cascades) see re-imported works as ordinary `work.changed updated`
  events.
- Rows are kept with their import; there is no purge yet (imports are few and small). Export
  files expire after 30 days; their rows stay as history.
- Revisit Step Functions if exports beyond 100,000 works or imports beyond 5,000 rows become a
  need, and the sheet columns if catalogers ask to edit visibility or publication in bulk.
