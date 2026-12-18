# 0036. PDF page text: the PDF's text layer, else Textract DetectDocumentText per page

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: D4 DetectDocumentText with the PDF's text
  layer); core team (sync per page in the page function, storage, the staff panel)
- **Slice:** S16e

## Context

S16d ([0034](0034-pdf-pages.md)) renders every page of a PDF into its own pyramid, one page per
invocation of `ingest-pdf-page`, and records in each page's `textLayer` attribute whether the
PDF carries text for it. Page-text search (S14c: page chunks and IIIF Content Search 2.0) needs
each page's words with boxes on the page's canvas, and staff need to check what was read. Many
library PDFs are born-digital or were OCR'd before (a text layer, free and exact); scans have no
text at all. Amazon Textract reads printed text in English, Spanish, German, French, Italian and
Portuguese and handwriting in English. `DetectDocumentText` costs $1.50 per 1,000 pages
(`AnalyzeDocument` LAYOUT $4, TABLES or FORMS $15-$50), synchronously up to 10 MB and 10,000 px
per image, 25 calls a second in the account.

## Decision

- **Where:** the page step reads the text of the page it renders, so no state, Lambda or queue
  is added to the workflow:
  - **Text layer first.** PDFium's text API gives each character, whether PDFium generated it
    (inferred spaces and line breaks) and whether its font maps it to Unicode, with its box
    mapped through `FPDF_PageToDevice` into the pixels of the render (the page rotation
    applied, as rendering does). Words are runs between spaces and line breaks; a layer counts
    when it has at least 50 characters (`TEXT_LAYER_MIN_CHARS`) of which at most 10 % are
    broken (unmapped, U+FFFD, private use, controls). The text is read before the page renders:
    the bitmap is a view of the WASM heap, which reading text may grow.
  - **Else Textract** `DetectDocumentText`, synchronous, on the rendered page sent as JPEG bytes
    (quality 90, else 75; scaled down only above 10,000 px, or when a photograph-heavy page is
    still above 10 MB, by the share of its area the limit allows, down to 2,000 px on the long
    edge, below which the page is kept without text), so Textract needs no access to any bucket and its relative boxes map to the canvas by a
    multiplication. The SDK retries throttling adaptively (6 attempts); anything still failing
    fails the page invocation, which the RenderPages map retries (the page renders again).
    Textract refusing the image (`BadDocument`, `UnsupportedDocument`, `DocumentTooLarge`,
    `InvalidParameter`) keeps the page complete without text and records
    `textError: {code: 'text-unreadable', message}` on it.
  - The raw response (blocks and model version) is kept privately at
    `text/<pairtree>/p0001.json` in the derivatives bucket, so pages can be re-processed (for
    example into lines or reading order) without paying Textract again.
- **Storage:** migration 0010 adds `page_texts`, one row per page derivative (`page_id`, with
  `file_set_id` and `page`, unique together), cascading from both. `engine` is
  `pdf:text-layer` or `textract:DetectDocumentText`; `text` is the page in reading order, a line
  per line (Textract's lines; the layer's own line breaks); `words` is
  `[[x, y, w, h, word, confidence], ...]` in reading order, in the canvas pixels of the page
  image (confidence 0-100, 100 for a text layer); `confidence` is OCR's mean word confidence
  (null for a layer); `raw_key` points at the raw response. At most 20,000 words are kept per
  page (a dense newspaper page has about 10,000), so a row stays well inside the Data API's
  1 MiB responses. The page row is completed and its text written in one transaction; a page
  Textract found nothing on has a row with empty text, a page whose text could not be read has
  none.
- **The `text` step** of the file set, recorded after the cover step checked the pages, sums
  up: `{pages, textLayer, ocr, none, words}`.
- **Admin API:** a page of `GET /works/{id}/file-sets/{fileSetId}/pages` gains `textEngine`;
  `GET /works/{id}/file-sets/{fileSetId}/pages/{seq}/text` returns the text, words, engine,
  confidence and the page image's size. **Staff UI:** under the viewer, a PDF page shows a
  **Page text** panel (source, word count, mean confidence and the text), or says no text was
  read.
- **Not in this slice:** IIIF text annotations on the public manifests (a `supplementing`
  AnnotationPage per canvas) and IIIF Content Search. They change the public canvases that the
  AV slice (S16c) is changing too, and S14c builds search on this table; both read `page_texts`
  as it is. Pages ingested before S16e have no text until they are ingested again.

## Alternatives considered

- **Async `StartDocumentTextDetection` on the whole PDF:** the same price, but an SNS topic, a
  publishing role, a callback Lambda and a token store keyed by JobId (task tokens do not fit
  `JobTag`), pagination of `GetDocumentTextDetection`, and boxes relative to Textract's own
  rendering of the PDF rather than the pyramid we serve.
- **A separate text state or map after RenderPages:** a second pass over every page, a second
  download and render per page, or the pyramid read back, for no gain: the page step already has
  the bitmap.
- **`AnalyzeDocument` LAYOUT** ($4 per 1,000 pages) for reading order of columns and headers:
  worth it for newspapers later; the raw responses kept here do not include layout, so that
  would read the pages again.
- **Textract only (ignore text layers):** pays for and degrades text the PDF already has.
- **Tesseract in Lambda:** Apache-2.0, but a native binary or a heavy WASM build, slower, and
  weaker on handwriting.

## Consequences

- A 1,000-page scanned book costs about $1.50 in Textract plus a few cents of page-function time
  and Step Functions transitions; born-digital pages are free. The S16e integration test checks
  it from the page logs on the deployed stage (at most $2 per 1,000 pages). **Measured on
  Cdl-demo** (a 1,000-page scanned book, ten pages at a time): every page read by Textract, the
  whole batch done in about 5.5 minutes; the page function ran 2,225 s in all, 1,747 s of it
  waiting on Textract (about 1.7 s a page); peak RSS 495 MB; $1.50 Textract + $0.09 Lambda +
  $0.13 Step Functions = **$1.71 per 1,000 pages**.
- Ten pages at a time per PDF and a reserved concurrency of 10 keep a stage at most at 10
  Textract calls in flight, under the account's 25 a second; several stages ingesting at once
  rely on the adaptive retries.
- Page text and raw responses are new rows and objects per file set: rows go with the work,
  objects stay behind like the pages themselves (the cleanup job is hardening work).
