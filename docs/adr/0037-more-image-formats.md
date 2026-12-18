# 0037. More image formats: JPEG 2000 through OpenJPEG WASM, multi-page TIFFs paged like PDFs

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: "what about different image types?");
  core team (decoder, memory limits, the TIFF split, the validator's messages)
- **Slice:** S16h

## Context

Image works took TIFF, JPEG, PNG, WebP, GIF and AVIF access files
([0032](0032-media-delivery-and-buckets.md)): what the pyramid step's sharp reads. Two formats
common in library masters were missing:

- **JPEG 2000** (JP2, JPX, raw codestreams). The prebuilt libvips inside sharp has no OpenJPEG,
  so sharp cannot read it. The repository is MIT and handed to CU; Kakadu is proprietary.
- **Multi-page TIFFs** (a scanned book in one file). The pyramid step read only the first
  directory, so pages 2 onwards were silently dropped. A pyramid TIFF also has several
  directories, but they are reduced-resolution copies of one image, not pages.

Other formats a cataloguer may try (HEIC, camera raw, JPEG XL, BMP, SVG) failed validation with
a message that named only the media type. Lambda memory is capped at 3008 MB in this account
([0026](0026-pyramid-step-within-3008-mb.md)).

## Decision

- **JPEG 2000 is an image access type** (`image/jp2`, `image/jpx`, `image/j2c` as `file-type`
  sniffs them). JPM (compound documents) and Motion JPEG 2000 are refused.
- **Decoder: OpenJPEG (BSD-2-Clause) compiled to WebAssembly, through the decode-only build of
  `@cornerstonejs/codec-openjpeg` (MIT).** The pyramid step recognises a JPEG 2000 master by its
  signature, decodes it to 8-bit pixels (`packages/ingest/src/process/jpeg2000/openjpeg.ts`;
  16-bit and signed samples are scaled, sYCC comes out as sRGB) and sharp writes the pyramid
  from those pixels, as it does for a rendered PDF page
  ([0034](0034-pdf-pages.md)). Its Emscripten loader is CommonJS that reads `__dirname`, which
  an ESM bundle does not have, so it is not bundled: the pyramid function's bundling copies the
  package's `package.json`, the decode-only loader and WASM into `node_modules/` beside the
  bundle, with `OPENJPEG-LICENSE.txt`, and the step requires it at run time.
- **Memory.** OpenJPEG decodes the whole image into a heap capped at 2 GiB that only grows, at
  about the file size plus 5 bytes per decoded 8-bit sample (measured: a 24-megapixel RGB
  image takes a 500 MB heap). So the step reads the codestream's main header first (SIZ, COD,
  COC) and decodes at a **reduced resolution level** when it must: never more than the level
  just above the pyramid's 15,000 px edge (sharp reduces the rest), and further down until the
  estimate fits a 1.25 GiB budget. Every decode runs in a fresh WASM instance of the module
  compiled once per process, dropped afterwards. A file whose smallest level does not fit fails
  with `image-too-large`. Gray and RGB only: the decoder rejects an alpha channel, and
  subsampled components, CMYK and samples over 16 bits are refused (`image-unreadable`), as is
  anything OpenJPEG cannot decode.
- **Multi-page TIFFs are paged like PDFs.** The `MediaKind` Choice sends the TIFF access file
  of an image work (once its sniffed type is known) to **SplitTiff** (`ingest-tiff-split`,
  512 MB, 2 min; step `pages`). It walks the master's directory chain with ranged reads (no
  download; classic and BigTIFF, either byte order, loops and out-of-file offsets refused) and
  counts as pages the directories that are not reduced-resolution copies or masks
  (`NewSubfileType` bit 0 or 2, or the old `SubfileType`). One page: the step records itself
  as `skipped` and the **TiffPages** Choice continues to the pyramid step as before. More than
  one (at most 2,000, `image-too-many-pages`): it writes a `pending` page row per page (label
  `p. N`, its directory in the attributes) and the page list, and TiffPages continues to the
  same **RenderPages** map, whose page function pyramids a TIFF page from its directory (sharp's
  `page`, the master cached in /tmp per environment, the pyramid step's 400 MP limit), then to
  the same cover step (`image-page-failed` names a page that failed). Finalize records the page
  count; the file set stays an `image`. Canvases come from the pages of a PDF or of an image
  file set with a page count, and the staff viewer shows such a file set page by page.
- **The validator names refused formats and says what to do:** HEIC/HEIF and camera raw (DNG,
  CR2, CR3, NEF, ARW, ORF, RW2, RAF) are kept only as preservation (P) files with a JPEG or
  TIFF access copy (libheif in sharp decodes AVIF only, `libheif-js` is LGPL-3 and HEVC is
  patent-encumbered; raw needs a demosaicing pipeline Meadow also leaves to the scanner's
  software); JPEG XL, JPM, BMP and Photoshop files are to be converted; SVG cannot be an access
  image (it can carry scripts). An access file whose content belongs to another work type says
  which one.

## Consequences

- JPEG 2000 masters show as deep-zoom images, thumbnails and downloads like any other image;
  the master in the masters bucket keeps full resolution and depth. A JP2 larger than the
  budget is pyramided at a lower resolution level rather than refused; the pyramid function
  logs the level (`JPEG 2000 decoded`) with its memory.
- Every TIFF access file costs one more small invocation (ranged reads of its directories) and
  a `pages` step row, `skipped` for one page. Multi-page TIFFs get every page as a canvas, in
  file order, each its own IIIF image.
- Two new step error codes: `image-too-many-pages` and `image-page-failed`.
- OpenJPEG's decoder runs on untrusted input inside WASM (memory-safe from the host's point of
  view); a malformed file fails its row.

## Alternatives considered

- **A libvips build with OpenJPEG** (a Lambda layer or a custom sharp build): a native binary
  to build and patch for arm64, against [0014](0014-iiif-image-service-behind-cloudfront-oac.md)'s
  prebuilt-sharp approach. Rejected.
- **Kakadu:** proprietary licence. Rejected.
- **Decode in tiles or regions** to avoid the whole-image heap: the WASM build exposes no region
  decoding; reduced levels cover the memory limit for any master within reach.
- **Count TIFF pages in the mime step** (no extra invocation for single-page TIFFs): mixes
  sniffing with structure, and the page rows still need a split step. Rejected.
- **sharp's page count** (`metadata().pages`): counts pyramid levels and thumbnails as pages and
  needs the whole file. Rejected.
