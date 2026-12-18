/**
 * The contract between the Admin API and the ingest functions (build plan §6.10, ADR 0023):
 * where a batch's uploads live in the stage's `ingest` bucket, what may be uploaded, and how
 * a validation run is requested. The Admin API signs upload URLs and starts runs; the
 * validator reads the uploads back:
 *
 *   batches/<batchId>/sheet.csv          the ingest sheet (one per batch; re-uploading replaces it)
 *   batches/<batchId>/files/<path>       the files the sheet's `filename` column names
 *
 * Objects in the ingest bucket expire after 30 days (ADR 0016).
 */

/** Environment variables of the functions that use the ingest bucket, validator and workflow. */
export const INGEST_ENV = {
  bucket: 'CDL_INGEST_BUCKET',
  validatorFunction: 'CDL_INGEST_VALIDATOR_FUNCTION',
  /** ARN of the IngestBatch state machine, which approval starts (ADR 0025). */
  stateMachine: 'CDL_INGEST_STATE_MACHINE',
  mastersBucket: 'CDL_MASTERS_BUCKET',
  derivativesBucket: 'CDL_DERIVATIVES_BUCKET',
  artifactsBucket: 'CDL_ARTIFACTS_BUCKET',
  /** The media bucket: streams and caption tracks (S16b), download copies of PDFs (S16d; ADR 0032). */
  mediaBucket: 'CDL_MEDIA_BUCKET',
  /** The stage's resource prefix (`cdl-demo`), which tags MediaConvert jobs (S16b). */
  stage: 'CDL_STAGE',
  /** Work types the validator accepts, comma-separated (`ingestibleWorkTypes` in `media.ts`). */
  ingestibleWorkTypes: 'CDL_INGESTIBLE_WORK_TYPES',
} as const;

/** The value of a required environment variable (one of `INGEST_ENV`); throws when unset. */
export function requiredEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

/** The input of an IngestBatch execution (ADR 0025). */
export interface ProcessingRequest {
  readonly batchId: string;
}

/**
 * The name of the IngestBatch execution that processes a batch approved at `version`. Starting
 * an execution under a name that is running returns it and one that already ran fails, so
 * repeating an approval never processes the batch twice.
 */
export function processingExecutionName(batchId: string, version: number): string {
  return `${batchId}-v${version}`;
}

/** Key of the batch's item manifest (the Distributed Map's ItemReader) in the artifacts bucket. */
export function batchItemsKey(batchId: string): string {
  return `${batchPrefix(batchId)}items.json`;
}

/** Prefix under which the Distributed Map writes its results (ResultWriter) for the batch. */
export function batchResultsPrefix(batchId: string): string {
  return `${batchPrefix(batchId)}results`;
}

/** Key of a PDF file set's page items (the RenderPages map's ItemReader) in the artifacts bucket. */
export function batchPagesKey(batchId: string, fileSetId: string): string {
  return `${batchPrefix(batchId)}pages/${fileSetId}.json`;
}

/** Prefix under which the RenderPages map writes its results for one PDF file set. */
export function batchPagesResultsPrefix(batchId: string, fileSetId: string): string {
  return `${batchPrefix(batchId)}pages/${fileSetId}-results`;
}

/** The asynchronous invocation payload of the ingest-validate function. */
export interface ValidationRequest {
  readonly batchId: string;
  /** The batch version `startValidation` set: it identifies the run. */
  readonly version: number;
}

export const BATCHES_PREFIX = 'batches/';

/** Prefix of everything uploaded for a batch. */
export function batchPrefix(batchId: string): string {
  return `${BATCHES_PREFIX}${batchId}/`;
}

export function batchSheetKey(batchId: string): string {
  return `${batchPrefix(batchId)}sheet.csv`;
}

/** Prefix of a batch's files; a file's sheet `filename` is its key below this prefix. */
export function batchFilesPrefix(batchId: string): string {
  return `${batchPrefix(batchId)}files/`;
}

export function batchFileKey(batchId: string, path: string): string {
  return `${batchFilesPrefix(batchId)}${path}`;
}

/** The content type the sheet must be uploaded with (the upload URL pins it). */
export const SHEET_CONTENT_TYPE = 'text/csv';

/** Sheets above this size are refused (about 5,000 richly described rows fit in 2 MiB). */
export const MAX_SHEET_BYTES = 10 * 1024 * 1024;

/** Rows per sheet; larger ingests are split into several batches. */
export const MAX_SHEET_ROWS = 5_000;

/** The largest single PUT S3 accepts; bigger masters need multipart uploads (not yet supported). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;

/** Upload URLs expire after this many seconds (build plan §6.10: 15 minutes). */
export const UPLOAD_URL_TTL_SECONDS = 15 * 60;

export const MAX_PATH_LENGTH = 1024;
const MAX_SEGMENT_LENGTH = 255;
const SEGMENT = /^[A-Za-z0-9_()-][A-Za-z0-9._() -]*$/;

/**
 * Why `path` is not an acceptable file path, or `undefined` if it is. Paths are relative,
 * `/`-separated, and use only S3-safe characters (letters, digits, space, `.`, `_`, `-`, `(`,
 * `)`); no segment may start with `.` or a space or end with `.` or a space.
 */
export function uploadPathProblem(path: string): string | undefined {
  if (path.length === 0) return 'is empty';
  if (path.length > MAX_PATH_LENGTH) return `is longer than ${MAX_PATH_LENGTH} characters`;
  for (const segment of path.split('/')) {
    if (segment === '') return 'has an empty segment (a leading, trailing or double "/")';
    if (segment.length > MAX_SEGMENT_LENGTH) {
      return `has a segment longer than ${MAX_SEGMENT_LENGTH} characters`;
    }
    if (!SEGMENT.test(segment) || segment.endsWith('.') || segment.endsWith(' ')) {
      return (
        `has an unsafe segment "${segment}": use letters, digits, space, ".", "_", "-", "(" ` +
        'and ")", not starting with "." or a space or ending with "." or a space'
      );
    }
  }
  return undefined;
}
