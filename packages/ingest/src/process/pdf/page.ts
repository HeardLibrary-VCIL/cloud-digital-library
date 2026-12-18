import { completePage, getDerivative, settlePage, type PageTextInput } from '@cdl/db';
import { textKey } from '@cdl/iiif-image/pairtree';
import { pyramidMetadata } from '@cdl/iiif-image/pyramid-metadata';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createPyramidTiff } from '../../pyramid/create-tiled-tiff.js';
import { PermanentError } from '../errors.js';
import { PageItem } from '../events.js';
import { tiffPageStep, type TiffPageDeps } from '../tiff/page.js';
import { PdfError } from './pdfium.js';
import {
  cachedMaster,
  masterRef,
  openMaster,
  PDF_MAX_PAGE_PIXELS,
  renderSize,
  SCRATCH,
  type PdfDeps,
} from './source.js';
import {
  fromTextract,
  ocrImage,
  textLayerOf,
  UnreadableTextError,
  type TextDetector,
} from './text.js';

/**
 * The page step (S16d, ADR 0034): one page of a PDF per invocation, rendered at 300 DPI into a
 * pyramid under the page's own key, so the IIIF image service serves it like any image, and its
 * text read (S16e, ADR 0036): the PDF's own text layer when it has a usable one, else Textract on
 * the rendered page. A page records itself and its text on its own rows in one transaction (no
 * `file_set_steps` row per page).
 */

/** Channels may differ by this much in a pixel that still counts as gray (JPEG noise). */
const GRAY_TOLERANCE = 6;

type PageDeps = PdfDeps & {
  readonly derivativesBucket: string;
  /** Textract's DetectDocumentText (S16e). */
  readonly detector: TextDetector;
};

/** Whether every pixel of RGBA `data` is gray (within JPEG noise). */
export function isGray(data: Uint8Array): boolean {
  for (let at = 0; at + 2 < data.length; at += 4) {
    const r = data[at] ?? 0;
    const g = data[at + 1] ?? 0;
    const b = data[at + 2] ?? 0;
    if (
      Math.abs(r - g) > GRAY_TOLERANCE ||
      Math.abs(g - b) > GRAY_TOLERANCE ||
      Math.abs(r - b) > GRAY_TOLERANCE
    ) {
      return false;
    }
  }
  return true;
}

export interface PageOutcome {
  readonly seq: number;
  readonly status: 'complete' | 'skipped' | 'gone';
}

/**
 * The page step: renders page `seq` and writes its pyramid under the page's key in the
 * derivatives bucket. A page that is already complete is left alone; a page that cannot be
 * rendered is marked failed (the cover step reports it) and fails its map item.
 */
export async function pageStep(deps: PageDeps, page: PageItem): Promise<PageOutcome> {
  const row = await getDerivative(deps.db, page.pageId);
  if (row === undefined) return { seq: page.seq, status: 'gone' };
  if (row.status === 'complete') return { seq: page.seq, status: 'skipped' };
  try {
    return await renderPage(deps, page, row.key);
  } catch (error) {
    if (error instanceof PermanentError) {
      await settlePage(deps.db, page.pageId, {
        status: 'failed',
        attributes: { error: { code: error.code, message: error.message } },
      });
    }
    throw error;
  }
}

async function renderPage(deps: PageDeps, page: PageItem, key: string): Promise<PageOutcome> {
  const started = Date.now();
  const path = await cachedMaster(deps, masterRef(deps.mastersBucket, page.master));
  const downloaded = Date.now();
  const dir = await mkdtemp(join(deps.tmpDir, SCRATCH));
  const pdf = await openMaster(path);
  try {
    if (page.seq > pdf.pageCount) {
      throw new PermanentError('pdf-unreadable', `The PDF has no page ${page.seq}`);
    }
    const info = pdf.pageInfo(page.seq - 1);
    const size = renderSize(info.widthPt, info.heightPt);
    // The page's own text in the pixels of the render (the canvas), read before rendering: the
    // rendered bitmap is a view of the WASM heap, which reading the text may grow and move.
    const layer =
      info.textChars > 0
        ? textLayerOf(pdf.chars(page.seq - 1, size.width, size.height), size.width, size.height)
        : undefined;
    let rendered;
    try {
      rendered = pdf.render(page.seq - 1, size.width, size.height);
    } catch (error) {
      if (error instanceof PdfError) throw new PermanentError('pdf-unreadable', error.message);
      throw error;
    }
    const renderedAt = Date.now();
    const destination = join(dir, 'page.tif');
    const grayscale = isGray(rendered.data);
    const built = await createPyramidTiff(
      { data: rendered.data, width: rendered.width, height: rendered.height, grayscale },
      destination,
      { maxInputPixels: PDF_MAX_PAGE_PIXELS },
    );
    const pyramided = Date.now();
    const { geometry } = built;
    // OCR reads the rendered page when it has no text worth keeping. A page whose text cannot
    // be read is still a page: it is kept without text, saying why.
    let image: Awaited<ReturnType<typeof ocrImage>> | undefined;
    let textError: { code: string; message: string } | undefined;
    const unreadable = (error: unknown): undefined => {
      if (!(error instanceof UnreadableTextError)) throw error;
      textError = { code: 'text-unreadable', message: error.message };
      return undefined;
    };
    if (layer?.usable !== true) {
      image = await ocrImage({
        data: rendered.data,
        width: rendered.width,
        height: rendered.height,
        grayscale,
      }).catch(unreadable);
    }
    rendered.release();
    const encoded = Date.now();
    await deps.store.upload(
      destination,
      { bucket: deps.derivativesBucket, key },
      { contentType: 'image/tiff', metadata: pyramidMetadata(geometry) },
    );
    const uploaded = Date.now();
    let text: PageTextInput | null = null;
    if (layer?.usable === true) {
      text = {
        engine: 'pdf:text-layer',
        text: layer.text,
        words: layer.words,
        confidence: null,
        rawKey: null,
      };
    } else if (image !== undefined) {
      try {
        const response = await deps.detector.detect(image.jpeg);
        const rawKey = textKey(page.fileSetId, page.seq);
        await deps.store.putText(
          { bucket: deps.derivativesBucket, key: rawKey },
          JSON.stringify({
            DocumentMetadata: response.DocumentMetadata,
            DetectDocumentTextModelVersion: response.DetectDocumentTextModelVersion,
            Blocks: response.Blocks,
          }),
          'application/json',
        );
        text = { ...fromTextract(response, geometry.width, geometry.height), rawKey };
      } catch (error) {
        unreadable(error);
      }
    }
    const { size: bytes } = await stat(destination);
    const settled = await completePage(
      deps.db,
      { pageId: page.pageId, fileSetId: page.fileSetId, seq: page.seq },
      {
        width: geometry.width,
        height: geometry.height,
        size: bytes,
        attributes: { levels: geometry.pages, grayscale, ...(textError ? { textError } : {}) },
      },
      text,
    );
    // What ADR 0034's limits rest on: time per phase and the process's peak memory; and what
    // ADR 0036's cost rests on: which pages Textract read.
    deps.logger?.info('Page rendered', {
      page: page.seq,
      widthPt: info.widthPt,
      heightPt: info.heightPt,
      width: size.width,
      height: size.height,
      megapixels: Math.round((size.width * size.height) / 1e5) / 10,
      grayscale,
      pyramidBytes: bytes,
      downloadMs: downloaded - started,
      renderMs: renderedAt - downloaded,
      pyramidMs: pyramided - renderedAt,
      ocrImageMs: encoded - pyramided,
      uploadMs: uploaded - encoded,
      textEngine: text?.engine ?? null,
      textWords: text?.words.length ?? 0,
      ...(image !== undefined ? { ocrBytes: image.jpeg.byteLength, ocrScale: image.scale } : {}),
      ...(textError ? { textError: textError.message } : {}),
      textMs: Date.now() - uploaded,
      maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    });
    return { seq: page.seq, status: settled ? 'complete' : 'gone' };
  } finally {
    pdf.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** One item of the RenderPages map: a page of a PDF, or of a multi-page TIFF (S16h). */
export async function handlePage(
  deps: PageDeps & TiffPageDeps,
  event: unknown,
): Promise<PageOutcome> {
  const page = PageItem.parse(event);
  deps.logger?.appendKeys({ batchId: page.batchId, fileSetId: page.fileSetId, page: page.seq });
  const { directory } = page;
  return directory !== undefined
    ? tiffPageStep(deps, { ...page, directory })
    : pageStep(deps, page);
}
