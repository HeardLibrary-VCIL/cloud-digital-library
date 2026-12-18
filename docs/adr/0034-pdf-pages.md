# 0034. PDF pages: PDFium WASM in Lambda, one page per invocation in a nested Distributed Map

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: D1 PDF first); core team (renderer, fan-out,
  limits, the cover and the download copy)
- **Slice:** S16d

## Context

Document works take a PDF as their access file ([0032](0032-media-delivery-and-buckets.md)). A
reader needs each page as a zoomable image, which the system already serves well: a pyramid
TIFF per IIIF image id, read by the IIIF Lambda with no database call
([0014](0014-iiif-image-service-behind-cloudfront-oac.md),
[0015](0015-pairtree-keys-for-file-set-objects.md)). S16a gave every page a
`file_set_derivatives` row whose id is its IIIF image id, and made finished pages canvases.
Lambda memory is capped at 3008 MB in this account ([0026](0026-pyramid-step-within-3008-mb.md)).
The repository is MIT and handed to CU, so GPL and AGPL renderers (mupdf, poppler, Ghostscript)
are out. The plan's spike measured PDFium compiled to WebAssembly: about 0.1 s per letter page
at 300 DPI, but a WASM heap that only grows (about 300 MB per large page in one process). A
Standard ProcessFileSet child has a 25,000-event history, which an Inline Map over a
1,000-page book would exceed.

## Decision

- **Renderer: PDFium through `@hyzyla/pdfium` (MIT wrapper; PDFium BSD-3-Clause).** Its
  `pdfium.wasm` is copied beside the bundles of `ingest-pdf-split` and `ingest-pdf-page` with
  PDFium's licence; no native binary joins sharp. `packages/ingest/src/process/pdf/pdfium.ts`
  calls the PDFium C API on the raw module (page sizes without loading pages, page labels, the
  text layer's character count, rendering into an RGBA bitmap) and reads the PDF straight into
  the WASM heap. **Every document opens in a fresh WASM instance** of the module compiled once
  per process, and closing it drops the instance, so a large page never weighs on the next one.
- **The flow** (the `MediaKind` Choice of ProcessFileSet, for access files of document works):
  - **SplitPdf** (`ingest-pdf-split`, 3008 MB, 10 GiB /tmp, 10 min; step `pages`) downloads the
    master to /tmp, records every page (size in points with rotation, label, text-layer
    characters, render size), writes one `pending` page row per page with an id minted in the
    function (UUIDv7) and its key `pyramids/<pairtree of the page id>.tif`, writes the page list
    `batches/<batch>/pages/<file set>.json` to the artifacts bucket, and copies the PDF to the
    media bucket as `media/<pairtree>/<file accession>.pdf` with
    `Content-Disposition: attachment` (a `download` derivative). A retried split keeps every
    page's id.
  - **RenderPages**, a Distributed Map nested in the ProcessFileSet child, reads that list and
    runs one **Standard** child per page, at most 10 at a time, that invokes `ingest-pdf-page`
    (3008 MB, 10 GiB /tmp, 5 min, reserved concurrency 10). The page function downloads the PDF
    once per environment (cached in /tmp by key and version), renders the page at 300 DPI
    (at least 1,500 px on the long edge, at most 15,000 px and 100 megapixels), checks whether
    every pixel is gray, writes the pyramid with sharp exactly as the pyramid step does (one
    channel for gray pages), uploads it with its `iiif-*` metadata and marks the row
    `complete` with its size and levels, or `failed` with the error. Failed pages are tolerated
    by the map and its results go to S3 (a 2,000-page PDF's outcomes would not fit the 256 KiB
    state).
  - **PdfCover** (`ingest-pdf-cover`, 512 MB; step `pyramid`) fails the file set with
    `pdf-page-failed`, naming the first failed page and its error, unless every page is
    complete; then it copies page 1's pyramid to the file set's own key, so the file set has an
    image like any other (thumbnails, cards, the staff UI's `hasImage`).
  - **Finalize** records `media_kind = pdf`, `page_count` and the cover's size.
- **Limits** (`PermanentError` codes): `pdf-encrypted` for PDFs that need a password to open
  (owner-password-only PDFs open and are accepted), `pdf-unreadable`, `pdf-too-many-pages`
  above 2,000 pages and `pdf-too-large` above 1 GiB: PDFium holds the whole file in its heap
  beside a 100-megapixel bitmap (400 MB) and sharp's buffers.
- **Manifests.** A page is an image canvas at the page's image service, labelled with the PDF's
  page label or `p. N`; documents read as `paged` unless the work says otherwise, so the public
  reader shows spreads; the manifest's `rendering` lists the PDFs (`/media/...`). The staff
  UI's viewer shows a PDF page by page with a Download PDF link (`GET
/works/{id}/file-sets/{fileSetId}/pages`, and `mediaKind`, `pageCount` and
  `delivery.download` on file sets); the public site's Download menu offers the PDF.
- **Measured** locally (Node 24, macOS arm64): a letter page renders and pyramids in about
  0.1 s; a 34 × 50 in poster page renders at the 100-megapixel cap (8,246 × 12,126) in 0.25 s
  plus 0.16 s for the pyramid, and ten in a row in one process peak at 1,725 MB RSS (older
  instances are collected; RSS falls back to about 850 MB between them). **On Cdl-demo**
  (arm64, 3008 MB; the S16d integration batch of a 3-page PDF, a 300-page book and the poster,
  304 page renders in all, read from the `Page rendered` logs): peak RSS 674 MB; renders average
  45 ms and pyramids 215 ms a page; the 100-megapixel poster page took 1.3 s to render, 1.2 s to
  pyramid (a 41 MB TIFF) and 0.4 s to upload at 628 MB RSS. The whole batch, the book included,
  finished in about a minute.

## Alternatives considered

- **Express children for RenderPages** (the plan's sketch): cheaper per page, but an Express
  execution ends after 5 minutes, while a page throttled by the reserved concurrency (10 file
  sets × 10 pages contend for 10 slots) waits with backoff for longer. Standard children wait as
  long as it takes; at about four transitions a page they cost about $0.10 per 1,000 pages.
- **An Inline Map** in the ProcessFileSet child: its events count against the child's 25,000,
  which a book of a few thousand pages would exhaust.
- **Rendering every page in the split function**: one invocation's heap grows by hundreds of
  MB per large page and the 15-minute limit bounds the book length.
- **pdf.js with `@napi-rs/canvas`** (Apache-2.0, MIT): works, but a native Skia binary per
  architecture and slower decoding of scanned pages; kept as the fallback.
- **mupdf, poppler, Ghostscript**: AGPL or GPL.
- **Textract's own PDF input** (async `StartDocumentTextDetection`): page text is S16e
  ([0036](0036-pdf-page-text.md)), and its geometry is relative to Textract's page rendering,
  not to the pyramid we serve.

## Consequences

- Each page is a IIIF image like any other: deep zoom, thumbnails, downloads and the page strip
  of both UIs work for PDFs without a PDF viewer in the browser.
- S16e reads the split's `textLayer` attribute per page to choose the PDF's own text over OCR,
  and writes page text against the page ids made here. Multi-page TIFFs (S16h) can reuse the
  RenderPages map with a different page function.
- Pages, the cover and the download copy are new objects per file set and are not deleted with
  the work, as for images (a cleanup job is hardening work).
- A PDF above 1 GiB or 2,000 pages must be split before ingest; raising the Lambda memory quota
  would raise both limits.
