import type { Logger } from '@aws-lambda-powertools/logger';
import type { Database } from '@cdl/db';
import { createHash } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PermanentError } from '../errors.js';
import type { MasterResult } from '../events.js';
import type { ObjectRef, ObjectStore } from '../objects.js';
import { openPdf, PdfError, type PdfDocument } from './pdfium.js';

/**
 * What the PDF steps share (S16d, ADR 0034): the limits, the render size of a page, the master
 * cached in /tmp and opening it. `split.ts` writes a file set's pages, `page.ts` renders one,
 * `cover.ts` checks them and gives the file set its own image.
 */

/** PDFs above this size are refused: PDFium holds the whole file in its heap (ADR 0034). */
export const PDF_MAX_BYTES = 1024 * 1024 * 1024;
/** More pages than this are refused (a 2,000-page volume is far past any CU book). */
export const PDF_MAX_PAGES = 2000;
/** Pages render at this resolution... */
export const PDF_RENDER_DPI = 300;
/** ...with at most this many pixels (the bitmap sits in the WASM heap and in sharp)... */
export const PDF_MAX_PAGE_PIXELS = 100_000_000;
/** ...and at least this long an edge, so small pages still zoom. */
export const PDF_MIN_LONG_EDGE = 1500;
/** ...and at most this long an edge: the pyramid's own limit (`MAX_DIMENSION`, without sharp). */
export const PDF_MAX_EDGE = 15000;
/** Characters a page needs to count as having a text layer (S16e uses it instead of OCR). */
export const TEXT_LAYER_MIN_CHARS = 50;

const POINTS_PER_INCH = 72;
/** Prefix of the cached master in /tmp; one per environment, replaced by the next master. */
const CACHE = 'cdl-pdf-';
/** Prefix of the page step's scratch directories in /tmp. */
export const SCRATCH = 'cdl-page-';
export interface PdfDeps {
  readonly db: Database;
  readonly store: ObjectStore;
  readonly mastersBucket: string;
  /** Where scratch files go: /tmp in Lambda. */
  readonly tmpDir: string;
  readonly logger?: Logger;
}

/** The pixel size page `widthPt` × `heightPt` (points) renders at. */
export function renderSize(widthPt: number, heightPt: number): { width: number; height: number } {
  if (!(widthPt > 0 && heightPt > 0)) {
    throw new PermanentError('pdf-unreadable', `A page has no size (${widthPt} × ${heightPt} pt)`);
  }
  let scale = PDF_RENDER_DPI / POINTS_PER_INCH;
  const long = Math.max(widthPt, heightPt);
  if (long * scale < PDF_MIN_LONG_EDGE) scale = PDF_MIN_LONG_EDGE / long;
  if (long * scale > PDF_MAX_EDGE) scale = PDF_MAX_EDGE / long;
  const area = widthPt * heightPt * scale * scale;
  if (area > PDF_MAX_PAGE_PIXELS) scale *= Math.sqrt(PDF_MAX_PAGE_PIXELS / area);
  return {
    width: Math.max(1, Math.floor(widthPt * scale)),
    height: Math.max(1, Math.floor(heightPt * scale)),
  };
}

/** The master of a PDF file set as an object reference. */
export function masterRef(bucket: string, master: MasterResult): ObjectRef {
  return {
    bucket,
    key: master.key,
    ...(master.versionId !== null ? { versionId: master.versionId } : {}),
  };
}

/**
 * The master in /tmp: downloaded once per environment and version, so the page invocations of
 * one PDF (or multi-page TIFF, S16h) that land in the same environment download it once. Any other cached master is removed
 * first, so /tmp holds one.
 */
export async function cachedMaster(deps: PdfDeps, master: ObjectRef): Promise<string> {
  const name = `${CACHE}${createHash('sha256')
    .update(`${master.bucket}/${master.key}#${master.versionId ?? ''}`)
    .digest('hex')
    .slice(0, 32)}`;
  const path = join(deps.tmpDir, name);
  const entries = await readdir(deps.tmpDir).catch(() => [] as string[]);
  if (entries.includes(name)) return path;
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(CACHE) || entry.startsWith(SCRATCH))
      .map((entry) => rm(join(deps.tmpDir, entry), { recursive: true, force: true })),
  );
  // Written under a temporary name: a crash mid-download leaves nothing that looks complete.
  const partial = `${path}.part`;
  await deps.store.download(master, partial);
  await rename(partial, path);
  return path;
}

export async function openMaster(path: string): Promise<PdfDocument> {
  try {
    return await openPdf(path);
  } catch (error) {
    if (error instanceof PdfError) throw new PermanentError(error.code, error.message);
    throw error;
  }
}

/** Pages are made for access files of document works only. */
export function requirePdf(item: { readonly role: string; readonly workType: string }): void {
  if (item.role !== 'A' || item.workType !== 'document') {
    throw new Error('Pages are made for access files of document works only');
  }
}
