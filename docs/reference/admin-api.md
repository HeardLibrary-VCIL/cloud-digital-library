# Admin API

`packages/admin-api` is a Hono app on one Lambda behind an HTTP API at the Api stack output
`AdminApiUrl` (`https://<api>.execute-api.us-east-1.amazonaws.com/api/admin/v1`). Every route
needs a Cognito access token of the stage pool (Data stack outputs `UserPoolId`,
`AdminUiClientId`); the handler also checks the caller's group: `viewer` reads, `editor`
writes, `admin` deletes. Writes need `If-Match` with the `ETag` you read (428 without it, 412
when stale); errors are RFC 9457 problem details
([ADR 0019](../adr/0019-admin-api-routes-auth-and-http-conventions.md)). Each write is one
transaction that also records a revision, rebuilds the work's search document and appends an
outbox event ([ADR 0020](../adr/0020-work-write-path.md)). `POST /works/publish`,
`/works/unpublish`, `/collections/{id}/add-works` and `/remove-works` do the same for up to
5,000 named works or every work of a batch, 500 per transaction, returning a cursor to continue;
a batch approved with `publishOnCompletion` or `collectionId` publishes or collects each work as
its last file set finishes ([ADR 0044](../adr/0044-bulk-publication-and-membership.md)).

```sh
npm run emit-openapi -w @cdl/admin-api   # after changing routes or schemas: rewrites openapi/admin.json
npm run generate-api-types -w @cdl/admin-ui   # then: regenerates the UI's typed client
```

**Batch ingest** ([ADR 0023](../adr/0023-batch-ingest-sheet-uploads-and-validation.md)): an
editor creates a batch (`POST /batches`, optionally with `Idempotency-Key`), asks for presigned
upload URLs for its CSV sheet and files (`POST /batches/{id}/uploads`; 15 minutes, content type
and size pinned) and PUTs the bytes straight to the stage `ingest` bucket, then starts
validation (`POST /batches/{id}/validate`, 202) and polls `GET /batches/{id}` until it is
`valid` or `invalid`; `GET /batches/{id}/rows?status=invalid` lists each row's errors.
`POST /batches/{id}/approve` (with `If-Match`) approves a valid batch and starts the IngestBatch
workflow ([ADR 0025](../adr/0025-batch-processing-workflow.md)): it creates the works and file
sets, then a Distributed Map runs mime → digest → exif → master → pyramid → finalize per file
(video and audio access files: probe → a MediaConvert job to HLS → collect → poster instead of
the pyramid, [ADR 0033](../adr/0033-video-and-audio-ingest-with-mediaconvert.md); a JPEG 2000
master is decoded by OpenJPEG (WASM) before its pyramid and a multi-page TIFF is split into page
pyramids, [ADR 0037](../adr/0037-more-image-formats.md); retried,
idempotent through `file_set_steps`); the batch ends `completed`, or
`completed_with_errors` with each failed row's error (`GET /batches/{id}` also counts the rows
per status, for progress). Pyramids stream through /tmp within the
sandbox's 3008 MB Lambda limit; inputs over 400 MP are refused
([ADR 0026](../adr/0026-pyramid-step-within-3008-mb.md)). The sheet has one row per file: `work_accession_number`, `file_accession_number`,
`filename`, `role` (`A` access, `P` preservation), optional `label`, and the work's MODS profile
columns (ADR 0012) plus `work_type`, `visibility` and `behavior` on the work's first row only;
an access row of a video or audio work may name an uploaded WebVTT file in `captions`, with
its language in `captions_language` (`en` when empty).

**Exports and re-imports** ([ADR 0027](../adr/0027-metadata-exports-and-csv-re-import.md)):
`POST /exports` with `format` `csv` or `mods` and an optional `selection` (keywords, a collection,
work ids) queues a job of the `metadata-jobs` function; poll `GET /exports/{id}` until it is
`completed`, then download from its `downloadUrl` (valid 5 minutes). The CSV is the metadata
sheet: `id`, `version`, `accession_number` and every MODS profile column, UTF-8 with BOM, cells
that a spreadsheet would run as formulas prefixed with `'`. To edit many records, change the
sheet and `POST /metadata-imports` with its size, PUT it to the returned URL, then
`POST /metadata-imports/{id}/start` and poll `GET /metadata-imports/{id}` (rows with their errors:
`/rows?status=invalid`). An import changes only MODS records; columns left out of the sheet keep
their values; if any row is invalid nothing changes; each updated work gets a new version and
revision.

The Api stack creates one HTTP API route per operation in `openapi/admin.json`, so emit before
deploying a new route. Staff users are created by an admin in the Cognito console or with
`aws cognito-idp admin-create-user` and added to one of the `admin`, `editor` or `viewer` groups.
