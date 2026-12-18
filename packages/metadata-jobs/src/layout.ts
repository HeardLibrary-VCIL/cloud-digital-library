/**
 * The contract between the Admin API and the metadata-jobs function (slice S9, ADR 0027): where
 * export files and import sheets live, how a job is requested, and the limits both sides apply.
 * The Admin API signs the URLs and invokes the function; the function reads and writes:
 *
 *   ingest bucket      imports/<importId>/sheet.csv     the uploaded sheet (expires after 30 days)
 *   artifacts bucket   exports/<exportId>/<file name>   the finished export (expires after 30 days)
 */

/** Environment variables of the functions that use the jobs and their buckets. */
export const METADATA_JOBS_ENV = {
  /** The function the Admin API invokes asynchronously. */
  jobsFunction: 'CDL_METADATA_JOBS_FUNCTION',
  ingestBucket: 'CDL_INGEST_BUCKET',
  artifactsBucket: 'CDL_ARTIFACTS_BUCKET',
} as const;

/** The asynchronous invocation payload of the metadata-jobs function. */
export interface JobRequest {
  readonly kind: 'export' | 'import';
  readonly id: string;
  /** The version the API gave the export or import when it queued or started it. */
  readonly version: number;
}

export const EXPORTS_PREFIX = 'exports/';
export const IMPORTS_PREFIX = 'imports/';

/** Key of an import's sheet in the ingest bucket. */
export function importSheetKey(importId: string): string {
  return `${IMPORTS_PREFIX}${importId}/sheet.csv`;
}

export type ExportFileFormat = 'csv' | 'mods';

/**
 * The download name of an export, e.g. `cdl-works-2026-10-09-4b5f6a7b.csv`: the day it was
 * created and the random end of its id (the start of a UUIDv7 is its timestamp).
 */
export function exportFileName(exportId: string, format: ExportFileFormat, createdAt: Date) {
  const day = createdAt.toISOString().slice(0, 10);
  return `cdl-works-${day}-${exportId.slice(-8)}.${format === 'csv' ? 'csv' : 'zip'}`;
}

/** Key of an export's file in the artifacts bucket. */
export function exportKey(exportId: string, fileName: string): string {
  return `${EXPORTS_PREFIX}${exportId}/${fileName}`;
}

export const EXPORT_CONTENT_TYPES: Readonly<Record<ExportFileFormat, string>> = {
  csv: 'text/csv; charset=utf-8',
  mods: 'application/zip',
};

/** An export larger than this is refused: narrow the selection. */
export const MAX_EXPORT_WORKS = 100_000;

/** At most this many works may be named one by one (`workIds`). */
export const MAX_EXPORT_WORK_IDS = 1_000;

/** Sheets above this size are refused, as ingest sheets are (ADR 0023). */
export const MAX_IMPORT_SHEET_BYTES = 10 * 1024 * 1024;

/** Rows per import; larger edits are split into several imports. */
export const MAX_IMPORT_ROWS = 5_000;

/** The content type the sheet must be uploaded with (the upload URL pins it). */
export const IMPORT_SHEET_CONTENT_TYPE = 'text/csv';

/** Sheet upload URLs expire after 15 minutes (build plan §6.10). */
export const IMPORT_UPLOAD_URL_TTL_SECONDS = 15 * 60;

/** Export download URLs are short-lived: the UI asks for a new one per download. */
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
