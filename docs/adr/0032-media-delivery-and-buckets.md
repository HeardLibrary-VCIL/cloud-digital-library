# 0032. Media kinds and delivery: a `media` bucket in Data, served at `/media/*` at unguessable paths

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: D1 PDF first, D2 public at unguessable paths,
  D3 native player and hls.js); core team (the bucket's stack, its policy, the canvas split)
- **Slice:** S16a (the foundation of S16b to S16h)

## Context

S16 adds video and audio (MediaConvert HLS) and PDF pages (rendered pages with page text) to a
system built for images. Images reach viewers as IIIF tiles cut from a pyramid at
`pyramids/<pairtree>/<file set>.tif` ([0014](0014-iiif-image-service-behind-cloudfront-oac.md),
[0015](0015-pairtree-keys-for-file-set-objects.md)); a work's canvases, its thumbnail, search
and collection cards and the staff UI's `hasImage` all key on "an access file set with a
pyramid". Streams, caption tracks and download copies are plain files that a browser fetches
itself: hls.js over XHR from the public site, which runs on another `*.cloudfront.net` origin
([0031](0031-standalone-public-site.md)), and the staff UI on its own origin.

The Data stack holds the stateful buckets and the Edge stack the distribution; a bucket policy
that names the distribution, as CloudFront origin access control (OAC) wants, is a cross-stack
cycle ([0016](0016-stage-buckets-and-their-stacks.md)). The validator accepted only image works
with TIFF, JPEG or PNG access files ([0023](0023-batch-ingest-sheet-uploads-and-validation.md)).
The demo stage is the only deployed target, so new media code must ship before a stage takes
the new work types.

## Decision

- **Media kinds.** Finalize records each file set's `media_kind` (`image`, `video`, `audio`,
  `pdf`, `other`) from its sniffed media type (`mediaKindOf` in `packages/ingest/src/media.ts`);
  migration 0009 backfills existing file sets the same way. Migration 0009 also adds
  `duration_ms`, `page_count` and `media` (probe facts) to `file_sets`, the step names `probe`,
  `transcode`, `poster`, `pages` and `text`, and the table **`file_set_derivatives`**: one row
  per PDF page (whose id is its IIIF image id), HLS stream, caption track or download copy,
  unique on (file set, kind, seq, language) with `NULLS NOT DISTINCT`, written by idempotent
  upserts and deleted with the file set.
- **Every file set keeps its own image.** `pyramid_key`, `width` and `height` stay "this file
  set's image": the image itself, a video's poster (S16b) or a PDF's cover (S16d). Thumbnails
  read `hasOwnImage` (the old `displayable` predicate), so cards, collection thumbnails and the
  staff UI work for every kind unchanged.
- **Canvases come from `canvasSources`.** A work's canvases are its image file sets and the
  finished pages of its PDFs, in rank then page order; a page canvas is an image canvas whose
  image is the page id. Video and audio canvases join in S16c, when manifests can show them.
  Image manifests are byte-identical to before (tested on PGlite and by the manifest snapshot).
- **Access types per work type.** The validator checks an access file's sniffed type against
  its work type's list: images add WebP, GIF and AVIF (sharp reads them; the pyramid is the same
  JPEG-tiled TIFF), and the lists for video, audio and documents are in place. **Which work
  types a stage ingests is the `ingest-validate` variable `CDL_INGESTIBLE_WORK_TYPES`**
  (`INGESTIBLE_WORK_TYPES` in the Ingest stack; `image` until a type's processing is complete),
  so code deploys dark and a type is switched on by changing one list.
- **A `media` bucket in the Data stack** (`cdl-<stage>-media-<account>`, the standard
  `CdlBucket`, server access logs under `media/`), keyed by pairtree: `media/<pairtree>/hls/…`,
  `media/<pairtree>/captions/<language>.vtt`, `media/<pairtree>/<name>.pdf` (helpers in
  `packages/iiif-image/src/pairtree.ts`, with the private `work/…/frames/` and `text/…` keys of
  the derivatives bucket). Keys are new per file set, so nothing needs a CloudFront invalidation.
- **Read by any CloudFront distribution of the account.** The bucket policy (Data stack) lets
  `cloudfront.amazonaws.com` `s3:GetObject` on `media/*` when `aws:SourceAccount` is the account
  and `AWS:SourceArn` is `arn:aws:cloudfront::<account>:distribution/*`. The Edge stack imports
  the bucket by name, so CDK writes no policy naming the distribution and there is no cycle.
- **Served at `/media/*`** on the stage's distribution: S3 origin with its own OAC, `GET`,
  `HEAD` and `OPTIONS` (cached, like IIIF), a year's TTL keyed on the path only, uncompressed,
  the managed CORS-S3Origin request policy so S3 answers preflights (the bucket's CORS rule
  allows `GET` and `HEAD` from any origin), and a response headers policy with the security
  headers and open CORS (`*`, exposing `Content-Length`, `Content-Range`, `Accept-Ranges`).
- **Public at unguessable paths (D2).** Like `/iiif/3/<file set>`, a media URL is reachable by
  anyone who has it and by no one who does not (UUIDv7 ids keep 74 random bits; no listing).
  Signed delivery for media and images together is its own slice (S16g).
- **CSPs allow media.** The staff UI adds `media-src 'self' blob:` (same-origin `/media/*`;
  hls.js plays MediaSource `blob:` URLs), the public site `media-src 'self' blob: <API origin>`.

## Alternatives considered

- **The media bucket in the Edge stack**, beside the UI bucket: an exact distribution ARN in
  the policy, but expensive-to-rebuild state in a stateless stack that dev stages destroy.
- **The derivatives bucket at `/media/*`**: one bucket fewer, but frame captures and raw text
  responses live there privately; a separate bucket keeps "everything here is public" simple.
- **A second distribution with a Lambda@Edge authorizer** (Meadow's streaming setup): per-request
  latency and cost, and its referer allowlist is weak; signed URLs are the better later step.
- **Signed delivery now** (D2, option B): every viewer and both APIs would need signing, and
  Safari would have to play through hls.js; deferred to S16g for images and media at once.
- **Splitting thumbnails and canvases later**: S16b and S16d both need it; doing it first, with
  image manifests pinned byte-identical, keeps each media slice small.

## Consequences

- S16b (video, audio) and S16d (PDF pages) write `file_set_derivatives` rows and objects under
  the new keys; S16c adds AV canvases to `canvasSources` and the manifest builder.
- In this shared account, an administrator who could create a distribution can already read
  the bucket, so the account-wide condition adds no real exposure; a production deployment can
  pin the exact distribution ARN from context after the first deploy.
- Deleting a work deletes its rows but, as for images, leaves its S3 objects (a cleanup job is
  hardening work).
- The integration tests can now run against demo with an existing-staff session
  (`tests/integration/support/admin-api.ts`); `tests/integration/media-delivery.test.ts` checks
  `/media/*`.
