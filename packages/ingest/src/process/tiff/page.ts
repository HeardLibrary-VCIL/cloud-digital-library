import { getDerivative, settlePage } from '@cdl/db';
import { pyramidMetadata } from '@cdl/iiif-image/pyramid-metadata';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createPyramidTiff,
  ImageTooLargeError,
  UnreadableImageError,
} from '../../pyramid/create-tiled-tiff.js';
import { PermanentError } from '../errors.js';
import type { PageItem } from '../events.js';
import type { PageOutcome } from '../pdf/page.js';
import { cachedMaster, masterRef, SCRATCH, type PdfDeps } from '../pdf/source.js';

/**
 * A page of a multi-page TIFF (S16h, ADR 0037), one per invocation of the RenderPages map's
 * page function, like a PDF page (ADR 0034): sharp pyramids the page's directory of the master
 * (cached in /tmp for the environment's next page) under the page's own key, with the pyramid
 * step's input limit (ADR 0026).
 */

export type TiffPageDeps = PdfDeps & {
  readonly derivativesBucket: string;
  /** The pyramid step's input limit in pixels. */
  readonly maxInputPixels: number;
};

/**
 * The TIFF page step: a page that is already complete is left alone; a page that cannot be
 * pyramided is marked failed (the cover step reports it) and fails its map item.
 */
export async function tiffPageStep(
  deps: TiffPageDeps,
  page: PageItem & { readonly directory: number },
): Promise<PageOutcome> {
  const row = await getDerivative(deps.db, page.pageId);
  if (row === undefined) return { seq: page.seq, status: 'gone' };
  if (row.status === 'complete') return { seq: page.seq, status: 'skipped' };
  try {
    return await pyramidPage(deps, page, row.key);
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

async function pyramidPage(
  deps: TiffPageDeps,
  page: PageItem & { readonly directory: number },
  key: string,
): Promise<PageOutcome> {
  const started = Date.now();
  const path = await cachedMaster(deps, masterRef(deps.mastersBucket, page.master));
  const downloaded = Date.now();
  const dir = await mkdtemp(join(deps.tmpDir, SCRATCH));
  try {
    const destination = join(dir, 'page.tif');
    let built;
    try {
      built = await createPyramidTiff(
        path,
        destination,
        { maxInputPixels: deps.maxInputPixels },
        { page: page.directory },
      );
    } catch (error) {
      if (error instanceof ImageTooLargeError) {
        throw new PermanentError('image-too-large', `Page ${page.seq}: ${error.message}`);
      }
      if (error instanceof UnreadableImageError) {
        throw new PermanentError('image-unreadable', `Page ${page.seq}: ${error.message}`);
      }
      throw error;
    }
    const pyramided = Date.now();
    const { geometry, input } = built;
    await deps.store.upload(
      destination,
      { bucket: deps.derivativesBucket, key },
      { contentType: 'image/tiff', metadata: pyramidMetadata(geometry) },
    );
    const { size: bytes } = await stat(destination);
    const settled = await settlePage(deps.db, page.pageId, {
      status: 'complete',
      width: geometry.width,
      height: geometry.height,
      size: bytes,
      attributes: { levels: geometry.pages },
    });
    deps.logger?.info('TIFF page pyramided', {
      page: page.seq,
      directory: page.directory,
      inputWidth: input.width,
      inputHeight: input.height,
      pyramidBytes: bytes,
      downloadMs: downloaded - started,
      pyramidMs: pyramided - downloaded,
      uploadMs: Date.now() - pyramided,
      maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    });
    return { seq: page.seq, status: settled ? 'complete' : 'gone' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
