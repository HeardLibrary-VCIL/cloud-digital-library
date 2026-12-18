import type { Logger } from '@aws-lambda-powertools/logger';
import {
  finalizeFileSet,
  finishProcessing,
  InvalidStateError,
  listFileSetSteps,
  listProcessingItems,
  markFileSetFailed,
  startProcessing,
  type Database,
  type ProcessingItem,
} from '@cdl/db';
import { batchItemsKey, batchResultsPrefix } from '../layout.js';
import { isAvWorkType, mediaKindOf } from '../media.js';
import { issueFromCaught } from './errors.js';
import {
  BatchEvent,
  FinalizeEvent,
  StepEvent,
  type DigestResult,
  type MasterResult,
  type MimeResult,
  type StartResult,
} from './events.js';
import type { ObjectStore } from './objects.js';
import { runStep } from './run-step.js';
import { digestStep, masterStep, sniffStep, uploadOf } from './steps.js';

/**
 * The function bodies of the IngestBatch workflow (ADR 0025), with their dependencies passed in
 * so tests run them against PGlite and an in-memory object store. The Lambda entry points in
 * `../lambda/` only build the dependencies. The exif and pyramid steps live with their libraries
 * (`exif-handler.ts`, `pyramid-handler.ts`) so only their bundles carry exifr and sharp.
 */

export interface ProcessDeps {
  readonly db: Database;
  readonly store: ObjectStore;
  readonly ingestBucket: string;
  readonly logger?: Logger;
}

export function parse<T>(schema: { parse(value: unknown): T }, event: unknown, logger?: Logger): T {
  const parsed = schema.parse(event);
  const { batchId, fileSetId, row } = parsed as {
    batchId?: string;
    fileSetId?: string;
    row?: number;
  };
  logger?.appendKeys({ batchId, fileSetId, row });
  return parsed;
}

/** The item fields of a step's input (the state also carries earlier results). */
export const strip = (item: StepEvent): ProcessingItem => {
  return {
    batchId: item.batchId,
    row: item.row,
    workId: item.workId,
    fileSetId: item.fileSetId,
    role: item.role,
    workType: item.workType,
    key: item.key,
    etag: item.etag,
    size: item.size,
    mime: item.mime,
    actor: item.actor,
    ...(item.captions !== undefined ? { captions: item.captions } : {}),
  };
};

export async function handleMime(deps: ProcessDeps, event: unknown): Promise<MimeResult> {
  const item = strip(parse(StepEvent, event, deps.logger));
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'mime',
    () => sniffStep(deps.store, uploadOf(item, deps.ingestBucket)),
    deps.logger,
  );
  return output;
}

export async function handleDigest(deps: ProcessDeps, event: unknown): Promise<DigestResult> {
  const item = strip(parse(StepEvent, event, deps.logger));
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'digest',
    () => digestStep(deps.store, uploadOf(item, deps.ingestBucket), item.size),
    deps.logger,
  );
  return output;
}

export async function handleMaster(
  deps: ProcessDeps & { readonly mastersBucket: string },
  event: unknown,
): Promise<MasterResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  const digest = parsed.results.digest;
  if (digest === undefined) throw new Error('The master step needs the digest result');
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'master',
    () =>
      masterStep(deps.store, uploadOf(item, deps.ingestBucket), item, {
        mime: parsed.results.mime?.mime ?? item.mime,
        digest,
        mastersBucket: deps.mastersBucket,
      }),
    deps.logger,
  );
  return output;
}

export async function handleFinalize(
  deps: Pick<ProcessDeps, 'db' | 'logger'>,
  event: unknown,
): Promise<{ readonly changed: boolean; readonly code?: string }> {
  const parsed = FinalizeEvent.parse(event);
  const { state } = parsed;
  const item = strip(state);
  deps.logger?.appendKeys({ batchId: item.batchId, fileSetId: item.fileSetId, row: item.row });
  if (parsed.action === 'mark-failed') {
    const steps = await listFileSetSteps(deps.db, item.fileSetId);
    const failedStep = steps.find((s) => s.status === 'failed' || s.status === 'running')?.step;
    const issue = issueFromCaught(parsed.state.error, failedStep);
    deps.logger?.warn('File set failed', { issue });
    const { changed } = await markFileSetFailed(deps.db, item, issue);
    return { changed, code: issue.code };
  }
  const { mime, digest, exif, master, pyramid, probe, collect, pages } = state.results;
  if (digest === undefined || master === undefined) {
    throw new Error('finalize needs the digest and master results');
  }
  if (item.role === 'A' && item.workType === 'image' && pyramid === undefined) {
    throw new Error('finalize needs the pyramid of an access file');
  }
  if (item.role === 'A' && isAvWorkType(item.workType) && collect === undefined) {
    throw new Error('finalize needs the stream of a video or audio access file');
  }
  if (item.role === 'A' && item.workType === 'video' && pyramid === undefined) {
    throw new Error('finalize needs the poster of a video access file');
  }
  if (
    item.role === 'A' &&
    item.workType === 'document' &&
    (pages === undefined || pyramid === undefined)
  ) {
    throw new Error('finalize needs the pages and cover of a PDF access file');
  }
  const type = mime?.mime ?? item.mime;
  // A TIFF of one page skipped its split and has no pages (S16h).
  const pageCount =
    item.workType === 'image' && pages?.pageCount === 1 ? null : (pages?.pageCount ?? null);
  return finalizeFileSet(deps.db, item, {
    mime: type,
    mediaKind: mediaKindOf(type),
    size: digest.size,
    sha256: digest.sha256,
    md5: digest.md5,
    masterKey: master.key,
    exif: exif?.exif ?? null,
    durationMs: collect?.hls.durationMs ?? null,
    media: probe?.media ?? null,
    pyramid: pyramid ?? null,
    pageCount,
  });
}

/** Item manifests are written in pages of this many rows. */
const ITEM_PAGE = 500;

/** start: create the records and write the item manifest; finish: settle the batch. */
export async function handleBatch(
  deps: Pick<ProcessDeps, 'db' | 'store' | 'logger'> & { readonly artifactsBucket: string },
  event: unknown,
): Promise<StartResult | { readonly status: string }> {
  const parsed = BatchEvent.parse(event);
  deps.logger?.appendKeys({ batchId: parsed.batchId });
  if (parsed.action === 'finish') {
    const failure =
      parsed.error !== undefined && parsed.error !== null
        ? { ...issueFromCaught(parsed.error), code: 'workflow-failed' }
        : undefined;
    const batch = await finishProcessing(deps.db, parsed.batchId, {
      reportKey: parsed.report?.Key ?? null,
      ...(failure !== undefined ? { failure } : {}),
    });
    deps.logger?.info('Batch finished', {
      status: batch.status,
      ok: batch.okCount,
      errors: batch.errorCount,
    });
    return { status: batch.status };
  }

  const location = {
    bucket: deps.artifactsBucket,
    itemsKey: batchItemsKey(parsed.batchId),
    resultsPrefix: batchResultsPrefix(parsed.batchId),
  };
  try {
    const started = await startProcessing(deps.db, parsed.batchId, parsed.executionArn);
    deps.logger?.info('Batch started', {
      createdWorks: started.createdWorks,
      createdFileSets: started.createdFileSets,
      failedRows: started.failedRows,
    });
  } catch (error) {
    if (error instanceof InvalidStateError && FINISHED.includes(error.status)) {
      deps.logger?.info('Batch already processed', { status: error.status });
      return { process: false, ...location, items: 0 };
    }
    // Not approved (or gone): the workflow fails, and finish leaves the batch as it is.
    throw error;
  }
  const items: ProcessingItem[] = [];
  for (;;) {
    const page = await listProcessingItems(deps.db, parsed.batchId, {
      after: items.at(-1)?.row ?? 0,
      limit: ITEM_PAGE,
    });
    items.push(...page);
    if (page.length < ITEM_PAGE) break;
  }
  await deps.store.putText(
    { bucket: location.bucket, key: location.itemsKey },
    JSON.stringify(items),
    'application/json',
  );
  return { process: true, ...location, items: items.length };
}

const FINISHED: readonly string[] = ['completed', 'completed_with_errors', 'failed'];
