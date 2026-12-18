import type { Logger } from '@aws-lambda-powertools/logger';
import {
  completeValidation,
  findAccessionConflicts,
  getBatch,
  type Database,
  type ValidationOutcome,
  type WorkType,
} from '@cdl/db';
import {
  batchFilesPrefix,
  batchSheetKey,
  MAX_SHEET_BYTES,
  uploadPathProblem,
  type ValidationRequest,
} from './layout.js';
import { isWebVtt, WEBVTT_HEAD_BYTES } from './captions.js';
import { sniffMime, SNIFF_BYTES, type SniffedType } from './mime.js';
import { validateRows } from './rules.js';
import { INGEST_COLUMNS as C, readIngestSheet } from './sheet.js';
import type { BatchStorage, StoredObject } from './storage.js';

/**
 * One validation run of a batch (build plan §6.4 ingest-validate; ADR 0023): read the sheet
 * from S3, list the batch's files, sniff the ones the sheet uses, look up accession numbers in
 * the database, apply the rules and record the outcome. The run is the batch `version` that
 * `startValidation` set; results of a superseded run are discarded.
 */

export interface ValidateDeps {
  readonly db: Database;
  readonly storage: BatchStorage;
  readonly logger?: Logger;
  /** Parallel S3 reads while sniffing. */
  readonly concurrency?: number;
  /** Work types the stage ingests (`CDL_INGESTIBLE_WORK_TYPES`); images only when absent. */
  readonly ingestibleWorkTypes?: readonly WorkType[];
}

export type ValidationResult =
  /** The outcome was recorded. */
  | { readonly status: 'applied'; readonly valid: boolean }
  /** The batch is not (or no longer) validating at this version; nothing was done. */
  | { readonly status: 'skipped' };

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const batchIssue = (code: string, message: string): ValidationOutcome => ({
  issues: [{ code, message }],
  rows: [],
  sheetKey: null,
});

/**
 * Decodes UTF-8 strictly: a sheet saved in another encoding would corrupt every non-ASCII cell.
 * A sheet that is not UTF-8 gets the first line that is not, so the cataloger can see which
 * accented letter Excel's plain "CSV" wrote in its own encoding.
 */
function decodeSheet(bytes: Uint8Array): { text: string } | { line: number } {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    return { text: decoder.decode(bytes) };
  } catch {
    let start = 0;
    for (let line = 1; ; line++) {
      const end = bytes.indexOf(0x0a, start);
      try {
        decoder.decode(bytes.subarray(start, end === -1 ? bytes.length : end));
      } catch {
        return { line };
      }
      // Unreachable in practice: some line fails when the whole sheet does.
      if (end === -1) return { line };
      start = end + 1;
    }
  }
}

/** The sheet-unreadable message: which line, and how to save the sheet from Excel instead. */
export function notUtf8Message(line: number): string {
  return `the sheet is not UTF-8 text (line ${String(line)} is the first that is not); in Excel, save it with Save As › "CSV UTF-8 (Comma delimited) (.csv)", not plain "CSV"`;
}

/** Everything a run finds out about a batch, without writing anything. */
export async function inspectBatch(
  deps: ValidateDeps,
  batchId: string,
): Promise<ValidationOutcome> {
  const { db, storage, concurrency = 16 } = deps;
  const sheetKey = batchSheetKey(batchId);
  const sheet = await storage.stat(sheetKey);
  if (sheet === undefined) {
    return batchIssue('sheet-missing', 'no sheet has been uploaded to this batch');
  }
  if (sheet.size > MAX_SHEET_BYTES) {
    return batchIssue(
      'sheet-too-large',
      `the sheet is ${sheet.size} bytes; the limit is ${MAX_SHEET_BYTES}`,
    );
  }
  const decoded = decodeSheet(await storage.read(sheetKey));
  if (!('text' in decoded)) return batchIssue('sheet-unreadable', notUtf8Message(decoded.line));
  const table = readIngestSheet(decoded.text);
  if (!table.ok) return { issues: table.issues, rows: [], sheetKey };

  const prefix = batchFilesPrefix(batchId);
  const files = new Map<string, StoredObject>();
  for (const object of await storage.list(prefix)) {
    if (!object.key.endsWith('/')) files.set(object.key.slice(prefix.length), object);
  }

  const referenced = [
    ...new Set(table.rows.map((row) => row.extras[C.filename] ?? '').filter((path) => path)),
  ].flatMap((path) => {
    const object = files.get(path);
    return uploadPathProblem(path) === undefined && object !== undefined && object.size > 0
      ? [{ path, object }]
      : [];
  });
  const sniffed = await mapLimit(referenced, concurrency, async ({ path, object }) => {
    const head = await storage.readStart(object.key, SNIFF_BYTES);
    return [path, await sniffMime(head, path)] as const;
  });
  const types = new Map<string, SniffedType>(sniffed);

  const captioned = [
    ...new Set(table.rows.map((row) => row.extras[C.captions] ?? '').filter((path) => path)),
  ].flatMap((path) => {
    const object = files.get(path);
    return uploadPathProblem(path) === undefined && object !== undefined && object.size > 0
      ? [{ path, object }]
      : [];
  });
  const webvtt = new Map<string, boolean>(
    await mapLimit(captioned, concurrency, async ({ path, object }) => {
      const head = await storage.readStart(object.key, WEBVTT_HEAD_BYTES);
      return [path, isWebVtt(head)] as const;
    }),
  );

  const column = (name: string) =>
    table.rows.map((row) => row.extras[name] ?? '').filter((value) => value !== '');
  const conflicts = await findAccessionConflicts(db, batchId, {
    works: column(C.workAccessionNumber),
    fileSets: column(C.fileAccessionNumber),
  });

  const facts = {
    files,
    types,
    webvtt,
    conflicts,
    ...(deps.ingestibleWorkTypes !== undefined
      ? { ingestibleWorkTypes: deps.ingestibleWorkTypes }
      : {}),
  };
  return { issues: [], rows: validateRows(table.rows, facts), sheetKey };
}

/**
 * Runs one validation and records it. A failure while inspecting (an unreadable object, a bug)
 * is recorded as a `validator-error` issue so the batch does not stay `validating`; a failure
 * to record is thrown (the function's error alarm fires, and the run goes stale).
 */
export async function validateBatch(
  deps: ValidateDeps,
  request: ValidationRequest,
): Promise<ValidationResult> {
  const { db, logger } = deps;
  const batch = await getBatch(db, request.batchId);
  if (batch?.status !== 'validating' || batch.version !== request.version) {
    logger?.info('Validation run is not current; skipping', {
      ...request,
      status: batch?.status,
      currentVersion: batch?.version,
    });
    return { status: 'skipped' };
  }

  let outcome: ValidationOutcome;
  try {
    outcome = await inspectBatch(deps, request.batchId);
  } catch (error) {
    logger?.error('Validation failed', { ...request, error });
    outcome = batchIssue(
      'validator-error',
      'validation failed unexpectedly; validate the batch again, and report it if this repeats',
    );
  }

  const batchAfter = await completeValidation(db, request.batchId, request.version, outcome);
  if (batchAfter === undefined) {
    logger?.info('Validation run was superseded while it ran', { ...request });
    return { status: 'skipped' };
  }
  const valid = batchAfter.status === 'valid';
  logger?.info('Validation recorded', {
    ...request,
    valid,
    rows: batchAfter.rowCount,
    invalidRows: batchAfter.errorCount,
    issues: outcome.issues.map((issue) => issue.code),
  });
  return { status: 'applied', valid };
}
