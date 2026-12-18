# 0026. Pyramid step: stream through /tmp within the sandbox's 3008 MB, refuse inputs above 400 MP

- **Status:** Accepted
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.4, §6.12, §8; slice S5b)
- **Slice:** S5b

## Context

The plan sizes `ingest-pyramid` at 8 GB of memory, 10 GB of /tmp, 10 minutes and reserved
concurrency 10. The sandbox account's Lambda memory quota is **3008 MB** (S3 found that
`CreateFunction` refuses more; the IIIF function runs at 3008 MB for the same reason). Raising the
quota is an account-level change and out of scope. Uploads are single PUTs of at most 5 GiB
(ADR 0023). serverless-iiif's `create-tiled-tiff.ts`, which the plan lifts, buffers the whole
pyramid in memory (`concat-stream`) before uploading it.

## Decision

- **Stream through /tmp.** The step downloads the master to /tmp, has sharp read it with
  `sequentialRead` and write the tiled JPEG pyramid (largest edge 15,000 px, 256 px tiles,
  quality 75) to /tmp, then uploads that file with a known length (ADR 0025, the lifted
  `packages/ingest/src/pyramid/create-tiled-tiff.ts`). sharp's cache is off; scratch
  directories of a crashed earlier invocation are swept first. The function has 3008 MB,
  10 GiB of /tmp, 15 minutes and reserved concurrency 10, so at most 10 pyramids run at once
  whatever the number of batches (throttled children wait and retry).
- **Refuse inputs above 400 megapixels** (`PYRAMID_MAX_INPUT_PIXELS`, e.g. 20,000 × 20,000) from
  the header alone, before decoding: such rows fail with `image-too-large` instead of running
  out of memory. The limit is an environment variable (`CDL_PYRAMID_MAX_PIXELS`) so a stage can
  be tuned without code.
- **Measured on dev-s5b** (arm64, 3008 MB, synthetic images through the real workflow; peak RSS
  of the function process, pyramid build time):

  | Input                                                             | Megapixels | Peak RSS | Build  |
  | ----------------------------------------------------------------- | ---------- | -------- | ------ |
  | striped TIFF, uncompressed noise 12,000 × 9,000 (324 MB file)     | 108        | 245 MB   | 1.8 s  |
  | striped TIFF, JPEG noise 8,000 × 8,000 (120 MB)                   | 64         | 210 MB   | 2.1 s  |
  | striped TIFF, deflate 15,000 × 15,000                             | 225        | 167 MB   | 2.8 s  |
  | striped TIFF, deflate 20,000 × 20,000                             | 400        | 224 MB   | 6.6 s  |
  | tiled TIFF, deflate 20,000 × 20,000                               | 400        | 219 MB   | 7.3 s  |
  | striped TIFF, deflate 30,000 × 30,000 (limit raised for the test) | 900        | 267 MB   | 10.7 s |
  | progressive JPEG 15,000 × 10,000                                  | 150        | 604 MB   | 2.0 s  |
  | interlaced PNG 15,000 × 10,000                                    | 150        | 574 MB   | 1.9 s  |
  | JPEG with EXIF orientation 6 (rotated) 15,000 × 10,000            | 150        | 578 MB   | 4.3 s  |
  | progressive JPEG 25,000 × 20,000 (limit raised)                   | 500        | 1,770 MB | 10.3 s |
  | interlaced PNG 30,000 × 20,000 (limit raised)                     | 600        | 1,999 MB | 14.9 s |

  Sequentially readable inputs (striped or tiled TIFF, baseline JPEG, non-interlaced PNG without
  rotation) stream: memory stays near 250 MB at any size. Inputs libvips must decode whole
  (progressive JPEG, interlaced PNG, a rotation by EXIF orientation) need about 3.5 bytes per
  pixel of 8-bit RGB, so 3008 MB holds about 800 MP of those, and about half that at 16 bits
  per sample. 400 MP keeps every input kind inside the quota with a margin.

- **The resulting large-file limits:** masters up to the 5 GiB upload limit fit /tmp with their
  pyramid (pyramids of the 15,000 px maximum are tens of MB); images up to 400 MP are
  pyramided; a streamed 400 MP TIFF takes seconds, so the 15-minute timeout is far away.

## Alternatives considered

- **Request a Service Quotas increase to 10,240 MB** (the plan's 8 GB) — an account-level change
  outside this slice; with it, raise `PYRAMID_MEMORY_MB` and the pixel limit (about 4× for
  non-streaming inputs). This is the first fallback if CU's masters exceed 400 MP.
- **A Fargate task for oversized images** (ECS `RunTask.sync` from the workflow when the header
  says the image is too large) — no memory ceiling worth the name, but a container image and a
  VPC with egress to S3, which the stack deliberately has none of (no NAT, no Docker); written
  down as the second fallback, in line with plan §8.
- **Higher limit for inputs known to stream** (striped TIFF without rotation) — 900 MP streamed at
  267 MB, but telling streamable inputs apart reliably needs TIFF directory parsing; not worth
  it before CU's largest masters are known.
- **Upstream's in-memory buffering** — the whole pyramid in memory plus a copy for the upload; it
  would fail long before the 3 GB ceiling for large maps.

## Consequences

- Rows above 400 MP fail with `image-too-large`; the batches UI (S9) shows it and the fix is a
  smaller access copy, a raised limit, or one of the fallbacks.
- S13's 1 GB TIFF load test should use CU's real masters; the measurements above are synthetic
  (flat or noise content), and real content changes the build time, not the memory.
- If the account's quota rises, change `PYRAMID_MEMORY_MB` and re-measure with the same steps.
