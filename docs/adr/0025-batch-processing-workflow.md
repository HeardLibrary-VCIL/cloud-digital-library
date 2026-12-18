# 0025. Batch processing: approval starts IngestBatch, a Distributed Map of idempotent steps

- **Status:** Accepted
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.1, §6.4, §6.5, §6.12; slice S5b)
- **Slice:** S5b

## Context

S5b turns an approved batch (ADR 0023) into works and file sets. The plan fixes the shape: a
Standard `IngestBatch` state machine with a Distributed Map (ItemReader from S3, MaxConcurrency
10, Retry with backoff, Catch → row failed, ToleratedFailurePercentage, ResultWriter → S3) over
Standard `ProcessFileSet` children of mime → digest → exif → master → pyramid → finalize, with
mark-failed on Catch and `file_set_steps` (Meadow's action states) for idempotency. A corrupt
TIFF must end the batch `completed_with_errors`, and approving again must be a no-op. It leaves
open how approval starts the workflow, when and how works are created, what each step reads,
how retries and step failures are classified, where masters go and how they are verified, and
what a finished file set changes on its work.

## Decision

**Approval starts the workflow.** `POST /batches/{id}/approve` approves (ADR 0023) and, while the
batch is still `approved`, calls `StartExecution` on `cdl-<stage>-ingest-batch` with
`{ batchId }` under the name `<batch id>-v<approved version>`. Step Functions returns the running
execution for a repeated name and input, and refuses a name that already ran, so approving
again (a no-op at the new version) can never process a batch twice; it also restarts a start
that failed (the API answered 500 and the batch stayed `approved`). Once the first step has run
the batch is `running`, and approving again only returns it. The Admin API may start this one
state machine only.

**IngestBatch.** `Start` (`ingest-batch`, action `start`) moves the batch `approved → running`,
records the execution ARN and creates the records in chunks of 25 works, one Data API
transaction each: the works of the describing rows (`work_type`, `visibility`, `behavior`, MODS),
their file sets (ranked per role in sheet order, status `processing`), the first access file as
the work's representative, version-1 revisions, documents and `work.changed created` events, and
links the rows (`processing`). A row whose accession number was taken since approval fails
(`work-exists`, `file-accession-exists`). It then writes the item manifest
`batches/<id>/items.json` (artifacts bucket): one item per file set still to process, with the
upload key, ETag and size validation recorded. The Distributed Map (`ProcessFileSets`, Standard
children, at most 10 in flight, 100 % tolerated failures) reads it and writes its results under
`batches/<id>/results/`; `Finish` counts the rows, fails any left unfinished (`not-processed`)
and sets `completed` or `completed_with_errors` (some row failed) with the result manifest as
`report_key`. A failure of `Start`, the map or `Finish` is caught by `FinishFailed`, which sets
`failed` with a `workflow-failed` issue. Starting a batch that already finished ends at
`AlreadyProcessed` without touching it.

**ProcessFileSet** passes one state along: the item plus `results.<step>`.

| Step     | Function (memory, timeout)         | Does                                                                                                                                                                                                       | May                                             |
| -------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| mime     | `ingest-mime` (512 MB, 2 min)      | sniffs the first 4,100 bytes (ADR 0023's rule)                                                                                                                                                             | read `batches/*` of ingest                      |
| digest   | `ingest-digest` (1,769 MB, 15 min) | full-object SHA-256 + MD5 in one stream; checks the validated size                                                                                                                                         | same                                            |
| exif     | `ingest-exif` (512 MB, 2 min)      | Meadow's TIFF/EXIF tag list via exifr and ranged reads; skipped for non-images; unreadable EXIF is recorded as none                                                                                        | same                                            |
| master   | `ingest-master` (512 MB, 10 min)   | server-side `CopyObject` to `masters/<pairtree>.<ext>` in the masters bucket with `ChecksumAlgorithm: SHA256`; the copy's full-object SHA-256 must equal the digest; digests and origin as object metadata | read uploads, write (and read back) `masters/*` |
| pyramid  | `ingest-pyramid` (ADR 0026)        | access files of image works only (a Choice)                                                                                                                                                                | read `masters/*`, write `pyramids/*`            |
| finalize | `ingest-finalize` (512 MB, 2 min)  | one transaction: the file set's facts and `complete`, the step, the row `completed`, the work's document rebuilt, `work.changed file-set-added`                                                            | Data API only                                   |

Every read of an upload carries the ETag validation recorded (`If-Match`, `CopySourceIfMatch`),
so a file replaced after validation fails its row with `file-changed` rather than ingesting
unvalidated bytes. Master keys follow ADR 0015's pairtree with the upload's extension
(`masterKey` in `@cdl/iiif-image/pairtree`); CopyObject handles the 5 GiB single-PUT limit of
ADR 0023, and multipart copies come with multipart uploads.

**TIFFs are recognised by their header.** `file-type` identifies a TIFF only when its first
directory lies within the 4,100-byte sample, and libtiff and libvips write it after the image
data: every large scanner TIFF sniffed as "not a recognised image" and failed validation. The
sniff rule (ADR 0023, used by the validator and the mime step) now also accepts the four TIFF and
BigTIFF headers as content evidence.

**Idempotency.** Each step calls `beginStep`: a step that already `succeeded` (or was `skipped`)
returns its recorded output without running; otherwise the attempt is counted, run and its
output or error stored. Finalize and mark-failed change nothing for a file set that is already
final, `Start` creates nothing for rows that already have a work, and `Finish` changes only a
`running` (or `approved`) batch. So Step Functions retries, a restarted execution or a replayed
state (TestState) redo no work.

**Retries and failures.** Steps throw `PermanentError` when retrying cannot help, with the row
error code as the message prefix (`file-changed`, `size-mismatch`, `checksum-mismatch`,
`image-unreadable`, `image-too-large`, `record-gone`); those are not retried. Throttled
invocations retry up to 8 times with backoff (pyramids share 10 reserved slots across batches);
Lambda service errors retry as CDK configures them; anything else retries twice (the pyramid
once) with exponential backoff and full jitter. Every step's Catch goes to `MarkFailed`
(`ingest-finalize`, action `mark-failed`): the file set and its row fail with the code, or
`step-failed` naming the step and the error, and the child ends in `FileSetFailed`, which the map
tolerates. The work of a failed file set stays (private, unpublished); its other file sets
complete normally.

**What a finished file set changes.** File sets are not part of the work row, as membership is
not part of the collection row (ADR 0020): finalize rebuilds the work's document and appends
`work.changed` with the new change kind `file-set-added` (and `fileSetId`) without bumping the
work's version, so ingest never makes a curator's `If-Match` stale. The representative file set
is chosen at creation, before the first revision; IIIF ignores it until it is displayable
(ADR 0022). Records are written as the approving user.

**Infrastructure.** The state machine and its seven functions live in the stateless Ingest stack
(`IngestWorkflow` construct), every function updating only after the migrator Trigger. The
state machine logs to `/cdl-<stage>/states/ingest-batch` at the stage level (ALL; ERROR on
demo, acknowledged for cdk-nag), traces with X-Ray and has a failed-executions alarm. It may read
the manifests and write the map results under `batches/*` of the artifacts bucket; CDK grants
the Lambda invocations and the Distributed Map's own child executions. The validator's failed
asynchronous invocations now go to an encrypted dead-letter queue `cdl-<stage>-ingest-dlq` with
an alarm (plan §6.2 "DLQ", §6.11).

## Alternatives considered

- **Creating each work in its first file set's finalize** — no up-front transaction, but works
  would appear in a nondeterministic order, ranks and the representative would race, and a work
  whose files all fail would not exist to show the failure on.
- **A separate ProcessFileSet state machine started with `.sync`** — a second ARN, role and
  log group for what the Distributed Map's item processor already is; the map runs the children
  as Standard executions with their own history.
- **The validated CSV as the ItemReader input** (the plan's wording) — the sheet does not carry
  file set ids, ETags or sniffed types; a JSON manifest built after the records exist does.
- **Re-validating the whole batch in the workflow** — the ETag on every read checks exactly what
  matters (the bytes are the validated bytes) per file, without a second sheet pass.
- **Bumping the work's version per finished file set** — 100 revisions of identical metadata for
  a 100-page book, and curators' edits during ingest would fail with 412.
- **Express children** — capped at 5 minutes, too short for pyramids (plan §4).

## Consequences

- S9 shows progress from the row statuses and errors, and can add `/retry-failed`: flip failed
  rows back to `processing` and start a new execution (a new name), and only the failed steps
  run again.
- S11's relay publishes `file-set-added`; the invalidator should purge the work's manifest on it.
- S12 adds the dashboard; the failure and DLQ alarms already exist and notify on test and demo.
- A batch of 5,000 rows creates its records in about 200 transactions inside the 5-minute start
  step; larger sheets are refused (ADR 0023).
