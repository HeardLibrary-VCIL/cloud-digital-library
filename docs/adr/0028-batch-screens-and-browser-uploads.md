# 0028. Batch, export and import screens; browser uploads straight to S3 with CORS from CloudFront

- **Status:** Accepted
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §6.1, §6.10, §6.13; slice S9)
- **Slice:** S9

## Context

S9's UI half is "Batches UI: upload, error table, progress polling, approve" plus screens for
the exports and re-imports of ADR 0027, in the staff UI of ADR 0024. Batch files and import
sheets reach S3 through presigned PUT URLs (ADR 0023): the browser sends the bytes to the
`ingest` bucket directly, a cross-origin request. ADR 0023 noted that this needs CORS on the
bucket; the UI's Content-Security-Policy allows `connect-src` only to itself and the Cognito
domain. The stateful Data stack owns the bucket and deploys before the Edge stack that creates
the CloudFront distribution, so the bucket cannot name the distribution's domain. Open were also
how folders of scans keep their paths, how progress is shown, and how downloads work.

## Decision

**Uploads go straight to S3.** The ingest bucket gets one CORS rule: `PUT` from
`https://*.cloudfront.net` (and `http://localhost:5173` on dev stages, for `npm run dev`),
request header `content-type`, exposing `ETag`. The UI's CSP adds the bucket's regional
virtual-hosted origin, `https://cdl-<stage>-ingest-<account>.s3.<region>.amazonaws.com`, to
`connect-src`, which is exactly what the SDK signs. A wildcard origin is acceptable because CORS
does not authorize anything here: each presigned URL is signed for one key, content type and
length for 15 minutes, and only an editor can obtain one; CORS only decides which pages may
read S3's answer. The UI uploads with `XMLHttpRequest` (upload progress), four at a time, asking
the API for URLs 100 files per request, and sends exactly the headers the API returned.

**Folders keep their paths.** Files can be chosen one by one (their names are the `filename`
values) or as a folder (`webkitdirectory`): a file's path below the chosen folder is its
`filename` value, so `box 1/scans/0001.tif` chosen as folder `box 1` is `scans/0001.tif`, as in
the sheet.

**Screens** (Cloudscape, as ADR 0024):

- **Batches**: list and create (with a fresh `Idempotency-Key`). A batch page shows its
  summary, sheet problems, an upload panel while uploads are allowed (with a warning that
  uploading to a valid batch requires validating again), Validate, Approve (after a
  confirmation, with `If-Match`), a processing progress bar from the new `rowCounts` of `GET
/batches/{id}` (rows per status; no migration), and the rows table with a "rows with errors"
  view (`invalid` rows after validation, `failed` rows after processing) and links to the works.
- **Exports**: format, keywords (prefilled from the works search's "Export results") and
  collection, a list that polls while any export runs, and a download button that fetches a
  fresh 5-minute URL and navigates to it (`Content-Disposition: attachment`, so the page stays).
- **Imports**: choose the edited sheet, which is uploaded and started in one action, then an
  import page with its counts, sheet problems and the rows (updated, unchanged, errors) with the
  version each row wrote.

Batch, export and import pages poll every 2 seconds while their job runs and stop when it ends;
lists poll only while one of their items runs. Viewers see everything read-only and may export;
editors upload, validate, approve and import.

## Alternatives considered

- **A custom resource in the Edge stack that writes the bucket's CORS rule with the exact
  distribution domain** — precise, but it would modify a Data stack resource from another stack
  (CloudFormation drift, and a Data stack update could drop the rule), for no gain in security.
- **Uploads through CloudFront to the bucket** — same origin and no CORS, but CloudFront would
  have to forward presigned signatures for another host, and the uploads would pass the edge
  for no benefit.
- **Uploads through the API** — the 6 MB Lambda payload limit (ADR 0023).
- **`fetch` for uploads** — no upload progress in browsers.
- **A separate jobs screen for exports and imports together** — they share little beyond
  "a job runs"; separate screens keep each one's controls next to its results.

## Consequences

- The browser end-to-end tests (`tests/e2e/metadata.spec.ts`) upload a sheet, a single file and
  a folder through the deployed UI, which exercises the CORS rule and the CSP for real.
- A production stage with its own domain should narrow `AllowedOrigins` to that domain.
- Uploads are single PUTs, so a file is at most 5 GiB (ADR 0023); multipart presigning would
  extend the upload panel, not change it.
