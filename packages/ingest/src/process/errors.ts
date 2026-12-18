import type { IngestIssue } from '@cdl/db';

/**
 * Errors of the processing steps (ADR 0025). A step throws `PermanentError` when trying again
 * cannot help (the upload changed, the image is unreadable, a checksum differs): the workflow
 * does not retry it and the row fails with its code. Anything else is retried with backoff and,
 * once the retries are spent, fails the row as `step-failed`.
 *
 * Lambda reports only an error's name and message to Step Functions, so the code travels as the
 * message prefix: `image-unreadable: Input file has corrupt header`.
 */

/** The Step Functions error name the workflow does not retry. */
export const PERMANENT_ERROR = 'PermanentError';

export const STEP_ERROR_CODES = [
  /** The upload is gone or is not the version validation saw (its ETag changed). */
  'file-changed',
  /** The copy in the masters bucket does not have the digest of the upload. */
  'checksum-mismatch',
  /** The size read differs from the size validation recorded. */
  'size-mismatch',
  /** The image cannot be decoded (corrupt or unsupported). */
  'image-unreadable',
  /** The image is larger than the pyramid step can process (ADR 0026). */
  'image-too-large',
  /** MediaConvert cannot read the video or audio file (corrupt, or no duration). */
  'media-unreadable',
  /** The video or audio runs longer than the workflow transcodes (S16b, ADR 0033). */
  'media-too-long',
  /** The access file of a video work has no video track. */
  'media-no-video',
  /** The access file of an audio work has no audio track. */
  'media-no-audio',
  /** The MediaConvert job failed on the file (its error code and message follow). */
  'transcode-failed',
  /** The PDF cannot be opened or a page cannot be rendered (corrupt, or not a PDF). */
  'pdf-unreadable',
  /** The PDF needs a password to open (owner-password-only PDFs open and are accepted). */
  'pdf-encrypted',
  /** The PDF is larger than the pages steps can hold in memory (ADR 0034). */
  'pdf-too-large',
  /** The PDF has more pages than one file set may have (ADR 0034). */
  'pdf-too-many-pages',
  /** A page of the PDF failed to render or never finished. */
  'pdf-page-failed',
  /** The multi-page TIFF has more pages than one file set may have (S16h, ADR 0037). */
  'image-too-many-pages',
  /** A page of the multi-page TIFF failed to pyramid or never finished. */
  'image-page-failed',
  /** The file set or its work was deleted while the batch was processing. */
  'record-gone',
  /** A step kept failing after its retries (timeouts, throttling, outages). */
  'step-failed',
] as const;
export type StepErrorCode = (typeof STEP_ERROR_CODES)[number];

export class PermanentError extends Error {
  override readonly name = PERMANENT_ERROR;
  constructor(
    readonly code: Exclude<StepErrorCode, 'step-failed'>,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

/** What a Catch puts at its result path: the error name and the Lambda's JSON error as Cause. */
export interface CaughtError {
  readonly Error?: string | undefined;
  readonly Cause?: string | undefined;
}

const MAX_MESSAGE = 1000;

/**
 * The error of a failed MediaConvert job in what its `.sync` task reports (the job, or a
 * `{ Job }` wrapper, with `ErrorCode` and `ErrorMessage`), if the cause is one.
 */
function mediaConvertError(cause: unknown): { code: number; message: string } | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined;
  const job: unknown = 'Job' in cause ? cause.Job : cause;
  if (typeof job !== 'object' || job === null || !('ErrorCode' in job)) return undefined;
  if (typeof job.ErrorCode !== 'number') return undefined;
  const message = 'ErrorMessage' in job ? job.ErrorMessage : undefined;
  return {
    code: job.ErrorCode,
    message: typeof message === 'string' ? message : 'no message',
  };
}

/** The row error for a step failure the workflow caught. */
export function issueFromCaught(caught: CaughtError, step?: string): IngestIssue {
  let message = caught.Cause ?? '';
  try {
    const cause = JSON.parse(message) as { errorMessage?: unknown };
    if (typeof cause.errorMessage === 'string') message = cause.errorMessage;
    const failed = mediaConvertError(cause);
    if (failed !== undefined) {
      return {
        code: 'transcode-failed',
        message: `MediaConvert error ${failed.code}: ${failed.message}`.slice(0, MAX_MESSAGE),
      };
    }
  } catch {
    // Not JSON: a Step Functions error such as States.Timeout carries plain text.
  }
  const coded = /^([a-z]+(?:-[a-z]+)*): ([\s\S]*)$/.exec(message);
  const code = coded?.[1];
  if (
    caught.Error === PERMANENT_ERROR &&
    code !== undefined &&
    (STEP_ERROR_CODES as readonly string[]).includes(code)
  ) {
    return { code, message: (coded?.[2] ?? '').slice(0, MAX_MESSAGE) };
  }
  const what = [caught.Error, message].filter((part) => part !== undefined && part !== '');
  return {
    code: 'step-failed',
    message: `${step !== undefined ? `The ${step} step failed: ` : ''}${what.join(': ')}`.slice(
      0,
      MAX_MESSAGE,
    ),
  };
}
