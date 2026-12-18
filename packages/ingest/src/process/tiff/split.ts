import type { Logger } from '@aws-lambda-powertools/logger';
import { ensurePages, type Database, type ProcessingItem } from '@cdl/db';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { batchPagesKey, batchPagesResultsPrefix } from '../../layout.js';
import { PermanentError } from '../errors.js';
import { StepEvent, type MasterResult, type PageItem, type PagesResult } from '../events.js';
import { parse, strip } from '../handlers.js';
import type { ObjectStore } from '../objects.js';
import { runStep, skipped, type Skipped } from '../run-step.js';
import { readTiffDirectories, tiffPages, TiffStructureError } from './directories.js';

/**
 * The TIFF split step (S16h, ADR 0037), for the TIFF access file of an image work: counts the
 * pages of the master from its directories (ranged reads, no download). A TIFF of one page
 * (with or without reduced-resolution directories) is skipped and keeps the pyramid step; a
 * multi-page TIFF gets a pending row per page and the item list the RenderPages map reads, as
 * a PDF does (ADR 0034), and its pages become canvases. Recorded as the file set's `pages` step.
 */

/** More pages than this are refused, as for a PDF (`PDF_MAX_PAGES`). */
export const TIFF_MAX_PAGES = 2000;

export interface TiffSplitDeps {
  readonly db: Database;
  readonly store: ObjectStore;
  readonly mastersBucket: string;
  readonly artifactsBucket: string;
  readonly logger?: Logger;
}

/** The TIFF split step: the page rows and RenderPages items of a multi-page TIFF. */
export async function tiffSplitStep(
  deps: TiffSplitDeps,
  item: ProcessingItem,
  master: MasterResult,
): Promise<PagesResult | Skipped<PagesResult>> {
  const ref = {
    bucket: deps.mastersBucket,
    key: master.key,
    ...(master.versionId !== null ? { versionId: master.versionId } : {}),
  };
  const started = Date.now();
  let directories;
  try {
    directories = await readTiffDirectories((offset, length) =>
      deps.store.readRange(ref, offset, length),
    );
  } catch (error) {
    if (error instanceof TiffStructureError) {
      throw new PermanentError('image-unreadable', error.message);
    }
    throw error;
  }
  const pages = tiffPages(directories);
  if (pages.length === 0) throw new PermanentError('image-unreadable', 'The TIFF has no image');
  if (pages.length > TIFF_MAX_PAGES) {
    throw new PermanentError(
      'image-too-many-pages',
      `The TIFF has ${pages.length} pages; at most ${TIFF_MAX_PAGES} can be ingested`,
    );
  }
  const location = {
    bucket: deps.artifactsBucket,
    itemsKey: batchPagesKey(item.batchId, item.fileSetId),
    resultsPrefix: batchPagesResultsPrefix(item.batchId, item.fileSetId),
  };
  deps.logger?.info('TIFF split', {
    directories: directories.length,
    pages: pages.length,
    splitMs: Date.now() - started,
  });
  if (pages.length === 1) return skipped({ pageCount: 1, textPages: 0, ...location });

  const rows = await ensurePages(
    deps.db,
    item.fileSetId,
    pages.map((page, at) => ({
      seq: at + 1,
      label: `p. ${at + 1}`,
      attributes: { directory: page.index, width: page.width, height: page.height },
    })),
    pyramidKey,
  );
  const items: PageItem[] = rows.map((row) => {
    const page = pages[row.seq - 1];
    if (page === undefined) throw new Error(`No page ${row.seq} in the TIFF`);
    return {
      batchId: item.batchId,
      fileSetId: item.fileSetId,
      pageId: row.id,
      seq: row.seq,
      master,
      directory: page.index,
    };
  });
  await deps.store.putText(
    { bucket: location.bucket, key: location.itemsKey },
    JSON.stringify(items),
    'application/json',
  );
  return { pageCount: pages.length, textPages: 0, ...location };
}

/** The TIFF split step, from the master the master step wrote. */
export async function handleTiffSplit(deps: TiffSplitDeps, event: unknown): Promise<PagesResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  const { master } = parsed.results;
  if (master === undefined) throw new Error('The TIFF split step needs the master result');
  if (item.role !== 'A' || item.workType !== 'image') {
    throw new Error('TIFF pages are made for access files of image works only');
  }
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'pages',
    () => tiffSplitStep(deps, item, master),
    deps.logger,
  );
  return output;
}
