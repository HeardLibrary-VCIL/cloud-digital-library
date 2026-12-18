import { ensurePages, getFileSetNames, upsertDerivative, type ProcessingItem } from '@cdl/db';
import { downloadKey, pyramidKey } from '@cdl/iiif-image/pairtree';
import { batchPagesKey, batchPagesResultsPrefix } from '../../layout.js';
import { PermanentError } from '../errors.js';
import { StepEvent, type MasterResult, type PageItem, type PagesResult } from '../events.js';
import { parse, strip } from '../handlers.js';
import { runStep } from '../run-step.js';
import {
  cachedMaster,
  masterRef,
  openMaster,
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  renderSize,
  requirePdf,
  TEXT_LAYER_MIN_CHARS,
  type PdfDeps,
} from './source.js';

/**
 * The split step (S16d, ADR 0034): opens the PDF, writes a pending row per page (each page's id
 * is its IIIF image id) and the list the RenderPages map reads, and copies the PDF to the media
 * bucket for download. Recorded as the file set's `pages` step.
 */

type SplitDeps = PdfDeps & { readonly artifactsBucket: string; readonly mediaBucket: string };

/** The split step: page rows, the RenderPages items and the download copy. */
export async function splitStep(
  deps: SplitDeps,
  item: ProcessingItem,
  facts: { readonly master: MasterResult; readonly size: number },
): Promise<PagesResult> {
  if (facts.size > PDF_MAX_BYTES) {
    throw new PermanentError(
      'pdf-too-large',
      `The PDF has ${Math.round(facts.size / 2 ** 20)} MiB; at most ` +
        `${PDF_MAX_BYTES / 2 ** 20} MiB can be split into pages`,
    );
  }
  const master = masterRef(deps.mastersBucket, facts.master);
  const started = Date.now();
  const path = await cachedMaster(deps, master);
  const downloaded = Date.now();
  const pdf = await openMaster(path);
  let pages;
  try {
    if (pdf.pageCount < 1) throw new PermanentError('pdf-unreadable', 'The PDF has no pages');
    if (pdf.pageCount > PDF_MAX_PAGES) {
      throw new PermanentError(
        'pdf-too-many-pages',
        `The PDF has ${pdf.pageCount} pages; at most ${PDF_MAX_PAGES} can be ingested`,
      );
    }
    pages = Array.from({ length: pdf.pageCount }, (_, index) => {
      const info = pdf.pageInfo(index);
      // Fails a page without a size here, before any page renders.
      const size = renderSize(info.widthPt, info.heightPt);
      return { seq: index + 1, info, size };
    });
  } finally {
    pdf.close();
  }
  const rows = await ensurePages(
    deps.db,
    item.fileSetId,
    pages.map(({ seq, info, size }) => ({
      seq,
      label: info.label ?? `p. ${seq}`,
      attributes: {
        widthPt: Math.round(info.widthPt * 100) / 100,
        heightPt: Math.round(info.heightPt * 100) / 100,
        renderWidth: size.width,
        renderHeight: size.height,
        textChars: info.textChars,
        textLayer: info.textChars >= TEXT_LAYER_MIN_CHARS,
      },
    })),
    pyramidKey,
  );
  const items: PageItem[] = rows.map((row) => ({
    batchId: item.batchId,
    fileSetId: item.fileSetId,
    pageId: row.id,
    seq: row.seq,
    master: facts.master,
  }));
  const itemsKey = batchPagesKey(item.batchId, item.fileSetId);
  await deps.store.putText(
    { bucket: deps.artifactsBucket, key: itemsKey },
    JSON.stringify(items),
    'application/json',
  );

  const names = await getFileSetNames(deps.db, item.fileSetId);
  if (names === undefined) {
    throw new PermanentError('record-gone', `File set ${item.fileSetId} was deleted`);
  }
  const download = downloadKey(item.fileSetId, names.accessionNumber, 'pdf');
  const filename = download.slice(download.lastIndexOf('/') + 1);
  await deps.store.copy(
    master,
    { bucket: deps.mediaBucket, key: download },
    {
      contentType: 'application/pdf',
      contentDisposition: `attachment; filename="${filename}"`,
      metadata: { 'cdl-file-set': item.fileSetId },
    },
  );
  await upsertDerivative(deps.db, {
    fileSetId: item.fileSetId,
    kind: 'download',
    key: download,
    mime: 'application/pdf',
    size: facts.size,
    label: names.label,
    status: 'complete',
  });
  const textPages = pages.filter((page) => page.info.textChars >= TEXT_LAYER_MIN_CHARS).length;
  deps.logger?.info('PDF split', {
    pages: pages.length,
    textPages,
    pdfBytes: facts.size,
    downloadMs: downloaded - started,
    splitMs: Date.now() - downloaded,
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  });
  return {
    pageCount: pages.length,
    textPages,
    bucket: deps.artifactsBucket,
    itemsKey,
    resultsPrefix: batchPagesResultsPrefix(item.batchId, item.fileSetId),
    download: { key: download, size: facts.size },
  };
}

/** The split step, from the master the master step wrote. */
export async function handleSplit(deps: SplitDeps, event: unknown): Promise<PagesResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  const { master, digest } = parsed.results;
  if (master === undefined || digest === undefined) {
    throw new Error('The split step needs the master and digest results');
  }
  requirePdf(item);
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'pages',
    () => splitStep(deps, item, { master, size: digest.size }),
    deps.logger,
  );
  return output;
}
