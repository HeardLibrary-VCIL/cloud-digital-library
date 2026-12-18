# 0047. The image service fits `!w,h` without upscaling; demo's Aurora floor is 16 ACU

- **Status:** Accepted; decision 4 (demo's Aurora floor) reverted the same day (project lead: "lets revert
  the change to set min to 16 acu."): demo is back to 0 ACU with a 1-hour auto-pause, 16 ACU max
- **Date:** 2026-11-06
- **Deciders:** project lead ("keep the 500k data. for the demo database minimum lets do 16 … Lets
  deploy the missing images fix to demo"); core team (the workaround, the manifest sizes)
- **Slice:** load-test follow-up

## Context

**Missing thumbnails.** On demo at 500k works, 23,023 public works (4.6%; 11% of the MET rung)
showed a grey placeholder on their search card while their work page showed the image. A card
asks the image service for `/full/!600,600/` (grid) or `!300,300` (list). iiif-processor 8.0.4,
inside our IIIF Lambda, answers **400 "Requested size requires upscaling"** for `!w,h` whenever
either side of the region is smaller than the box, even when the fitted image is a downscale
(`calculator.js`, v3 `size()`: it compares the box, not the fitted size, with the region). A
553 × 1467 image at `!600,600` should be 226 × 600. The check is still in 8.1.0-rc.0. The work
page uses tiles and `!160,160`, which succeed; the content embedder already avoided the form
(ADR 0040). The IIIF Image API 3.0 says `!w,h` returns the largest image that fits within w × h
**and** within the region, so upscaling never arises without `^`.

The manifest builder named `!300,300` for every image over 300 px on its long side, so 4,461
manifests had a thumbnail our server refused. The Lambda logged none of these 400s: the
processor returns them as an error result, which the wrapper passed on without logging.

**Aurora floor.** The project lead set demo's minimum capacity to 16 ACU in the console (maximum was
already 16, ADR 0045's load test), to keep the 500k-work library responsive. CDK still said 0,
so the next deploy would have put it back.

## Decision

1. **The image service fixes the size before the processor sees it**
   (`packages/iiif-image/src/best-fit.ts`, used by the vendored wrapper). For a v3 `!w,h` the
   library would refuse, the region is computed with the library's own calculator and the size is
   rewritten: `max` when the box exceeds the region on both axes (the region at its own size),
   otherwise `w,` or `,h` by the constraining side, which is never larger than the region. Sizes
   the library already accepts are untouched, as are `^!w,h`, and `w,`, `,h` and `w,h` larger
   than the region still answer 400, as the specification requires. v2 is unchanged (v2 has no
   `^` and allows upscaling). No patch to `node_modules`; it can go when upstream fixes the check.
2. **Manifest thumbnails** are `max` for an image within 300 × 300, `!300,300` when both sides
   are at least 300 px, otherwise `300,` or `,300`, so other servers' clients and caches see a
   size every level-2 server accepts.
3. **Every 4xx the image Lambda answers is logged** at `warn` (status, path, reason), whether the
   error was thrown or returned by the processor.
4. **Demo's Aurora minimum is 16 ACU** (`DEMO_MIN_ACU` in `infra/lib/stages.ts`); the template
   then carries no auto-pause setting, matching the console change. share and dev stages are
   unchanged (0 ACU, auto-pause). _Reverted 2026-11-06: demo's minimum is 0 ACU again, with
   `SecondsUntilAutoPause` 3600; `DEMO_MIN_ACU` is gone. The Data stack still names auto-pause
   only for a floor of 0._

## Consequences

- Search cards, list rows, collection cards, the hero and the admin viewer render for small
  images without client changes, and external viewers get the same answers.
- CloudFront cached the 400s; after the deploy the affected `/iiif/3/*` image paths are
  invalidated once.
- **Demo always runs at 16 ACU** (min = max): no scaling, no auto-pause and no resume delay,
  at 16 ACU-hours per hour whether used or not. Lowering the floor is a one-line change.
- The demo guide's "wake Aurora" steps now apply to share only.
