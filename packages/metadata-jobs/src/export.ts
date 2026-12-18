import type { Logger } from '@aws-lambda-powertools/logger';
import {
  claimExport,
  completeExport,
  countExportWorks,
  exportWorks,
  failExport,
  recordExportProgress,
  type Database,
  type ExportedWork,
  type MetadataExport,
} from '@cdl/db';
import { toModsXml, type ModsRecord } from '@cdl/domain';
import { strToU8, Zip, ZipDeflate } from 'fflate';
import {
  EXPORT_CONTENT_TYPES,
  exportFileName,
  exportKey,
  MAX_EXPORT_WORKS,
  type JobRequest,
} from './layout.js';
import { BOM, csvLines, EXPORT_HEADERS, exportRow } from './sheet.js';
import type { JobStorage, ObjectWriter } from './storage.js';

/**
 * The export job (slice S9, ADR 0027): claims a queued export, streams the works its selection
 * matches into the artifacts bucket as a CSV sheet (formula-safe, re-importable) or a zip of
 * MODS 3.8 documents, and records the result or the failure on the export.
 */

export interface JobDeps {
  readonly db: Database;
  readonly storage: JobStorage;
  readonly logger: Logger;
  /** Milliseconds left before the function times out (Lambda's context); unlimited in tests. */
  readonly remainingMs?: () => number;
  /** How often progress is recorded (also the job's heartbeat). */
  readonly progressEveryMs?: number;
}

/** A failure staff can act on: recorded with this message, and not rethrown. */
export class JobFailure extends Error {
  override readonly name = 'JobFailure';
}

/** Stop this long before the timeout, so the failure can still be recorded. */
const SAFETY_MARGIN_MS = 60_000;

export function checkTime(deps: JobDeps, what: string): void {
  if (deps.remainingMs !== undefined && deps.remainingMs() < SAFETY_MARGIN_MS) {
    throw new JobFailure(
      `the ${what} did not finish within the 15 minutes a job may run; split it into smaller parts`,
    );
  }
}

/** A throttle: true at most once per `everyMs`. */
export function every(everyMs: number): () => boolean {
  let last = Date.now();
  return () => {
    const now = Date.now();
    if (now - last < everyMs) return false;
    last = now;
    return true;
  };
}

const encoder = new TextEncoder();

/** Zip entry names: the accession number made filesystem-safe, unique within the zip. */
function entryNamer(): (work: ExportedWork) => string {
  const used = new Set<string>();
  return (work) => {
    const base = work.accessionNumber.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
    let name = `${base}.xml`;
    if (used.has(name.toLowerCase())) name = `${base}-${work.id.slice(-8)}.xml`;
    used.add(name.toLowerCase());
    return name;
  };
}

/** Writes the works as a zip of MODS documents, one `<accession number>.xml` per work. */
async function writeModsZip(
  writer: ObjectWriter,
  pages: AsyncIterable<ExportedWork[]>,
  onPage: (count: number) => Promise<void>,
): Promise<void> {
  const pending: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((error, chunk) => {
    if (error) failure = error;
    else pending.push(chunk);
  });
  const flush = async () => {
    if (failure !== null) throw failure;
    for (const chunk of pending.splice(0)) await writer.write(chunk);
  };
  const nameOf = entryNamer();
  for await (const page of pages) {
    for (const work of page) {
      const entry = new ZipDeflate(nameOf(work), { level: 6 });
      zip.add(entry);
      entry.push(strToU8(toModsXml(work.mods as ModsRecord)), true);
    }
    await flush();
    await onPage(page.length);
  }
  zip.end();
  await flush();
}

/** Writes the works as the metadata sheet (UTF-8 with BOM, CRLF). */
async function writeCsv(
  writer: ObjectWriter,
  pages: AsyncIterable<ExportedWork[]>,
  onPage: (count: number) => Promise<void>,
): Promise<void> {
  await writer.write(encoder.encode(BOM + csvLines([EXPORT_HEADERS])));
  for await (const page of pages) {
    await writer.write(encoder.encode(csvLines(page.map(exportRow))));
    await onPage(page.length);
  }
}

export type ExportOutcome =
  | { readonly status: 'skipped' }
  | { readonly status: 'completed' | 'failed'; readonly export: MetadataExport | undefined };

export async function runExport(deps: JobDeps, request: JobRequest): Promise<ExportOutcome> {
  const { db, logger } = deps;
  const claimed = await claimExport(db, request.id, request.version);
  if (!claimed) {
    logger.info('Export already claimed or no longer queued; nothing to do', { ...request });
    return { status: 'skipped' };
  }
  const { version } = claimed;
  let writer: ObjectWriter | undefined;
  try {
    const workCount = await countExportWorks(db, claimed.selection);
    if (workCount > MAX_EXPORT_WORKS) {
      throw new JobFailure(
        `the selection matches ${workCount} works; at most ${MAX_EXPORT_WORKS} can be exported ` +
          'at once, so narrow it with keywords or a collection',
      );
    }
    await recordExportProgress(db, claimed.id, version, { workCount, processedCount: 0 });
    const downloadName = exportFileName(claimed.id, claimed.format, claimed.createdAt);
    const key = exportKey(claimed.id, downloadName);
    writer = deps.storage.createExport({
      key,
      contentType: EXPORT_CONTENT_TYPES[claimed.format],
      downloadName,
    });
    let processed = 0;
    const due = every(deps.progressEveryMs ?? 3_000);
    const onPage = async (count: number) => {
      processed += count;
      checkTime(deps, 'export');
      if (due()) {
        const ours = await recordExportProgress(db, claimed.id, version, {
          workCount,
          processedCount: processed,
        });
        if (!ours) throw new JobFailure('the export was stopped');
      }
    };
    const pages = exportWorks(db, claimed.selection);
    if (claimed.format === 'csv') await writeCsv(writer, pages, onPage);
    else await writeModsZip(writer, pages, onPage);
    const { size } = await writer.complete();
    writer = undefined;
    const completed = await completeExport(db, claimed.id, version, {
      resultKey: key,
      resultSize: size,
      workCount: processed,
    });
    logger.info('Export completed', { exportId: claimed.id, works: processed, bytes: size });
    return { status: 'completed', export: completed };
  } catch (error) {
    await writer?.abort().catch((abortError: unknown) => {
      logger.warn('Could not abort the export upload', { error: abortError });
    });
    const expected = error instanceof JobFailure;
    const failed = await failExport(
      db,
      claimed.id,
      expected ? error.message : 'the export failed unexpectedly; the error has been logged',
      version,
    );
    if (!expected) throw error;
    logger.warn('Export failed', { exportId: claimed.id, reason: error.message });
    return { status: 'failed', export: failed };
  }
}
