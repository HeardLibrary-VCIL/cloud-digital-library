import type { Logger } from '@aws-lambda-powertools/logger';
import {
  findDerivative,
  pageProgress,
  pageTextSummary,
  type Database,
  type ProcessingItem,
} from '@cdl/db';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { pyramidMetadata, PYRAMID_TILE_SIZE } from '@cdl/iiif-image/pyramid-metadata';
import { PermanentError } from '../errors.js';
import { StepEvent, type PagesResult, type PyramidResult } from '../events.js';
import { parse, strip } from '../handlers.js';
import type { ObjectStore } from '../objects.js';
import { runStep } from '../run-step.js';

/**
 * The cover step (S16d, ADR 0034), after the RenderPages map: every page must be complete, and
 * the first page's pyramid becomes the file set's own image (thumbnails, cards, `hasImage`).
 * The pages of a multi-page TIFF (S16h, ADR 0037) end here too. Recorded as the file set's
 * `pyramid` step; it carries no PDFium or sharp. It then records the `text` step (S16e,
 * ADR 0036): how many pages kept their text layer, how many Textract read and how many have no
 * text.
 */

export interface CoverDeps {
  readonly db: Database;
  readonly store: ObjectStore;
  readonly derivativesBucket: string;
  readonly logger?: Logger;
}

/**
 * The cover step: every page must be complete; the first page's pyramid becomes the file set's
 * own image (a server-side copy with the same `iiif-*` metadata).
 */
export async function coverStep(
  deps: CoverDeps,
  item: ProcessingItem,
  pages: PagesResult,
): Promise<PyramidResult> {
  const progress = await pageProgress(deps.db, item.fileSetId);
  if (progress.total !== pages.pageCount || progress.complete !== progress.total) {
    const first = progress.firstUnfinished;
    const error = first?.attributes?.['error'] as { message?: unknown } | undefined;
    const why =
      first === null
        ? `${progress.total} of ${pages.pageCount} pages have rows`
        : `page ${first.seq} ${typeof error?.message === 'string' ? `failed: ${error.message}` : 'did not finish'}`;
    const tiff = item.workType === 'image';
    throw new PermanentError(
      tiff ? 'image-page-failed' : 'pdf-page-failed',
      `${progress.complete} of ${pages.pageCount} pages were ${tiff ? 'pyramided' : 'rendered'}; ${why}`,
    );
  }
  const cover = await findDerivative(deps.db, item.fileSetId, 'page', 1);
  const levels = Number(cover?.attributes?.['levels']);
  const width = cover?.width ?? null;
  const height = cover?.height ?? null;
  if (cover === undefined || width === null || height === null || !(levels >= 1)) {
    throw new Error(`Page 1 of ${item.fileSetId} has no pyramid geometry`);
  }
  const geometry = {
    width,
    height,
    pages: levels,
    tileSize: PYRAMID_TILE_SIZE,
  };
  const key = pyramidKey(item.fileSetId);
  await deps.store.copy(
    { bucket: deps.derivativesBucket, key: cover.key },
    { bucket: deps.derivativesBucket, key },
    { contentType: 'image/tiff', metadata: pyramidMetadata(geometry) },
  );
  deps.logger?.info('Cover', { pages: pages.pageCount, coverPage: cover.id });
  return { key, width: geometry.width, height: geometry.height, pages: geometry.pages };
}

/** The cover step, once the RenderPages map finished. */
export async function handleCover(deps: CoverDeps, event: unknown): Promise<PyramidResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  const pages = parsed.results.pages;
  if (pages === undefined) throw new Error('The cover step needs the split result');
  if (item.role !== 'A' || (item.workType !== 'document' && item.workType !== 'image')) {
    throw new Error('Covers are made for access files of document and image works only');
  }
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'pyramid',
    () => coverStep(deps, item, pages),
    deps.logger,
  );
  // A multi-page TIFF's pages have no text yet (S16h): only PDF pages are read (S16e).
  if (item.workType === 'image') return output;
  await runStep(
    deps.db,
    item.fileSetId,
    'text',
    async () => {
      const summary = { ...(await pageTextSummary(deps.db, item.fileSetId)) };
      deps.logger?.info('PDF text', summary);
      return summary;
    },
    deps.logger,
  );
  return output;
}
