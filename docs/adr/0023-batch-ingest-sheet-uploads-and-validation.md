# 0023. Batch ingest: one row per file, presigned uploads, asynchronous run-versioned validation

- **Status:** Accepted; amended by [ADR 0056](0056-sample-sheets-and-fix-it-checks.md) (rows
  carry warnings that do not make them invalid)
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.4–§6.6, §6.10; slice S5a)
- **Slice:** S5a

## Context

S5a adds the first half of batch ingest: `POST /batches`, presigned uploads, a validator
(headers, files exist, MIME per role, accession numbers unique) with per-row errors, and
approval. The plan fixes the tables (`ingest_batches`, `ingest_rows`), the 15-minute presigned
PUTs pinned to the batch prefix and content type, the `ingest-validate` function (1 GB, 5 min)
and Meadow's rule "validate against reality first". It leaves open the sheet's shape, the S3
layout, how validation is started and reported, how approval behaves, and the endpoint syntax:
the plan writes `POST /batches/{id}:validate`, but HTTP API routes document path variables only
as whole path segments (`/pets/{petID}`, greedy `{proxy+}`), and the Hono router reads `:` as
the start of a parameter. S5b (processing) and S9 (batches UI) build on these choices.

## Decision

**Sheet: one row per file** (as Meadow's ingest sheets), grouped into works by
`work_accession_number` in sheet order. Required columns: `work_accession_number`,
`file_accession_number`, `filename` (path below the batch's files), `role` (`A` access, shown;
`P` preservation, kept) and the profile's `titleInfo.title`; optional `label`. The work is
described **once, on its first row**, by the MODS profile columns of ADR 0012 plus `work_type`
(default `image`), `visibility` (default `private`) and `behavior`; its other rows must leave
them empty. Row numbers everywhere are spreadsheet rows (header = 1), so `ingest_rows.row_number`
starts at 2 (migration 0006). Sheets are UTF-8 CSV, at most 10 MiB and 5,000 rows.

**Uploads.** Keys are `batches/<batch id>/sheet.csv` and `batches/<batch id>/files/<path>` in
the stage `ingest` bucket (30-day expiry). `POST /batches/{id}/uploads` takes the sheet's size
and/or up to 100 files (`path`, `contentType`, `size`) and returns presigned PUT URLs valid for
15 minutes whose signature covers `content-type` and `content-length` (the presigner signs
neither by default), so S3 refuses any other type or size. Paths use only S3-safe characters
(letters, digits, space, `.`, `_`, `-`, `(`, `)`), no `.`/`..` or empty segments. Single PUTs
cap files at 5 GiB; multipart uploads can come later. Requesting URLs for a `valid` or
`validating` batch returns it to `created`, so a batch is never approved on files that changed
after validation; the validator also records each file's ETag, size and sniffed type in its row
for S5b to copy exactly that version.

**Validation is asynchronous and identified by the batch version.** `POST /batches/{id}/validate`
moves the batch to `validating` (version + 1) and invokes `cdl-<stage>-ingest-validate` with
`{ batchId, version }` (event invocation, no retries), answering 202; clients poll the batch.
The function reads the sheet, lists the batch's files, sniffs each referenced file's first
4,100 bytes with `file-type` (magic bytes, then extension, then `application/octet-stream`; a
rewrite of Meadow's rule), looks up accession numbers, applies the rules and records everything
in one transaction **only if the batch is still `validating` at that version**: results of a
superseded run (new uploads, a second run after a stale one) are discarded. A run that fails
while inspecting, or that the API cannot start, records a `validator-error` issue; a run that
dies is considered stale after 6 minutes (longer than the 5-minute timeout) and may be
restarted. The validator stats objects by listing their exact key: its `s3:ListBucket` is
conditioned on the `batches/` prefix, which a HeadObject request does not carry, so a missing
sheet would otherwise be a 403. Validation never creates works or file sets.

**Rules** (`packages/ingest/src/rules.ts`, one table, each with a stable code): `required`,
`invalid-value`, `work-columns-repeated`, `metadata-invalid` (the ADR 0012 row→record check),
`work-type-unsupported` (only image works until S16), `work-exists`, `work-reserved` (another
approved/running batch creates it), `work-without-access-file`, `file-accession-duplicate`,
`file-accession-exists`, `file-accession-reserved`, `path-invalid`, `file-duplicate`,
`file-missing` (with a case-insensitive hint), `file-empty`, `mime-not-allowed` (access files of
image works must be TIFF, JPEG or PNG by content; preservation files may be anything).
Sheet-level issues, stored in `ingest_batches.issues`: `sheet-missing`, `sheet-too-large`,
`sheet-unreadable` (not UTF-8), `sheet-invalid` (CSV syntax, columns, no rows), `too-many-rows`,
`validator-error`. A batch is `valid` only with at least one row, every row valid and no sheet
issue; otherwise `invalid`, with `errors[]` per row (`code`, `message`, `row`, `column`,
`repeat`) and `GET /batches/{id}/rows?status=invalid`.

**Approval.** `POST /batches/{id}/approve` needs `If-Match` (428/412 as ADR 0019) and the `valid`
status (otherwise 409 `invalid-state`); it records `approved_by/at`. Approving an approved (or
later) batch at its new version is a no-op 200; a retry with the old ETag gets 412 and the
current ETag, as everywhere. Approved and running batches reserve their accession numbers
against other batches; since two batches can both be valid with the same numbers, approval
re-checks the batch's numbers against works, file sets and reserving batches in its
transaction, under a transaction-scoped advisory lock that serializes approvals, and answers
409 `conflict` (validate again) when one was taken. S5b makes approval start the IngestBatch
workflow. Upload URLs are signed before a `valid` batch is reopened, so a signing failure
leaves it valid.

**Endpoints and roles.** Custom methods are sub-paths (`/validate`, `/approve`; later
`/retry-failed`), not `:validate` suffixes, for the routing reasons above. `GET` batches and rows: viewer;
create, uploads, validate, approve: editor. `POST /batches` accepts `Idempotency-Key`: a retry
by the same user with the same label returns the first batch (200); other reuse is 409. A new
problem type `urn:cdl:problem:invalid-state` (409) covers actions the status forbids.

**Infrastructure.** A new stateless `Cdl-<stage>-Ingest` stack holds the validator (S5b adds
the state machines there). It may `s3:GetObject` and `s3:ListBucket` on `batches/*` of the
ingest bucket and use the Data API. The admin-api function may `s3:PutObject` on `batches/*`
(presigned URLs are signed with its credentials) and `lambda:InvokeFunction` on the validator,
both as literal ARNs.

## Alternatives considered

- **One row per work with `|`-separated file columns** — fewer rows for single-image works, but
  ingest rows map to file sets (`ingest_rows.file_set_id`), and multi-file works with labels and
  roles become hard-to-align cells.
- **Validating synchronously in the API** — simpler, but bounded by API Gateway's 30 s and the
  function's 29 s for up to 5,000 S3 reads, and not reusable by S5b's workflow.
- **Presigned POST policies** — can bound size with `content-length-range`, but the plan chose
  PUT, and signing the exact length gives a tighter bound.
- **Uploads through the API** — 6 MB Lambda payload limit, double transfer cost.
- **Approving per row (partial batches)** — Meadow requires the whole sheet to be valid; fixing
  the sheet and re-validating is cheap and keeps works and reports in step.

## Consequences

- S5b reads valid rows (`data.work` on the describing row, `data.file` with key, ETag, size and
  MIME), creates works and file sets, and records progress in `ingest_rows`/`file_set_steps`.
- The batches UI (S9) needs CORS on the ingest bucket for browser PUTs from the CloudFront
  origin; it is not configured yet.
- Sheets cannot yet attach files to existing works or carry MODS XML; both would be new columns
  and rules.
- Revisit the 5 GiB single-PUT limit (multipart presigning) when CU's largest masters are known.
