import type { Logger } from '@aws-lambda-powertools/logger';
import {
  beginTranscript,
  TRANSCRIBE_RECIPE,
  TRANSCRIBE_RECIPE_TAG,
  transcriptionSource,
  type Executor,
  type TranscriptionSource,
} from '@cdl/db';
import { transcriptPrefix } from '@cdl/iiif-image/pairtree';
import { z } from 'zod';
import { EVENT_SOURCE } from '../layout.js';

/**
 * TranscribeFileSet's Check step (S2; design report §3.5). The event that starts the workflow is
 * a hint: Check reads the database again, so a replay, a later backfill and a live event take
 * the same path, and only a file set that should be transcribed reaches Transcribe.
 */

/** Media types Amazon Transcribe reads directly, with the `MediaFormat` it is told. */
export const TRANSCRIBE_MEDIA_FORMATS: Readonly<Record<string, string>> = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
};

/** Transcribe's input limit: larger masters need an audio-only extract first (L2). */
export const TRANSCRIBE_MAX_BYTES = 2_000_000_000;

export type SkipReason =
  /** The file set no longer exists. */
  | 'gone'
  /** Not a finished video or audio access file. */
  | 'not-av'
  /** The probe found no audio track: nothing to hear, and free regardless of the setting. */
  | 'no-audio'
  /** A transcript (or `no-speech`) of this master by this recipe exists. */
  | 'current'
  /** Transcribing this master failed before; only an explicit retry tries again. */
  | 'failed-before'
  /** The batch did not ask for transcription (the stage default is off). */
  | 'batch-off'
  /** Not a format Transcribe reads, or over 2 GB: needs the audio extract (L2). */
  | 'needs-extract'
  /** The master changed between reading and recording the job. */
  | 'changed';

/** An explicit request (staff or a backfill), which needs no batch setting. */
export interface TranscriptionRequest {
  readonly by: string;
  readonly reason: string;
}

export type Decision =
  | { readonly decision: 'skip'; readonly reason: SkipReason }
  | {
      readonly decision: 'transcribe';
      readonly mediaFormat: string;
      /** The transcript's version: the same while a job of this master runs, else one more. */
      readonly version: number;
      readonly requestedBy: string;
    };

/** The policy, in order (report §3.5), for the transcript in `language`. */
export function decideTranscription(
  source: TranscriptionSource | undefined,
  options: {
    readonly language: string;
    readonly request?: TranscriptionRequest | undefined;
    readonly retryFailed?: boolean | undefined;
  },
): Decision {
  const skip = (reason: SkipReason): Decision => ({ decision: 'skip', reason });
  if (source === undefined) return skip('gone');
  const { sha256 } = source;
  if (
    source.role !== 'A' ||
    (source.mediaKind !== 'video' && source.mediaKind !== 'audio') ||
    source.status !== 'complete' ||
    sha256 === null ||
    source.masterKey === null
  ) {
    return skip('not-av');
  }
  if (source.audioTracks === 0) return skip('no-audio');
  const ofThisMaster = source.transcripts.filter(
    (t) => t.mediaSha256 === sha256 && t.recipe === TRANSCRIBE_RECIPE,
  );
  if (ofThisMaster.some((t) => t.status === 'complete' || t.status === 'no-speech')) {
    return skip('current');
  }
  if (ofThisMaster.some((t) => t.status === 'failed') && options.retryFailed !== true) {
    return skip('failed-before');
  }
  if (options.request === undefined && !(source.batch?.processing.transcribe ?? false)) {
    return skip('batch-off');
  }
  const mediaFormat = source.mime === null ? undefined : TRANSCRIBE_MEDIA_FORMATS[source.mime];
  if (mediaFormat === undefined || (source.size ?? 0) > TRANSCRIBE_MAX_BYTES) {
    return skip('needs-extract');
  }
  const existing = source.transcripts.find((t) => t.language === options.language);
  const running =
    existing?.status === 'pending' &&
    existing.mediaSha256 === sha256 &&
    existing.recipe === TRANSCRIBE_RECIPE;
  return {
    decision: 'transcribe',
    mediaFormat,
    version: existing === undefined ? 1 : running ? existing.version : existing.version + 1,
    requestedBy: options.request?.by ?? source.batch?.approvedBy ?? 'ingest',
  };
}

/**
 * A Transcribe job's name: ids and hashes only, never titles (Transcribe's guidance on name
 * fields), and the same for the same master and attempt, so a replay finds its job.
 */
export function transcriptionJobName(
  jobPrefix: string,
  fileSetId: string,
  sha256: string,
  version: number,
): string {
  return `${jobPrefix}-${fileSetId}-${sha256.slice(0, 8)}-${TRANSCRIBE_RECIPE_TAG}-${String(version)}`;
}

/** The workflow's input: its `file-set-added` event, or a direct request. */
const FileSetAddedEvent = z.object({
  source: z.literal(EVENT_SOURCE),
  'detail-type': z.literal('work.changed'),
  detail: z.object({
    change: z.literal('file-set-added'),
    fileSetId: z.uuid(),
    batchId: z.uuid().optional(),
  }),
});
const DirectRequest = z.strictObject({
  fileSetId: z.uuid(),
  batchId: z.uuid().optional(),
  request: z.strictObject({ by: z.string().min(1), reason: z.string().min(1) }).optional(),
  retryFailed: z.boolean().optional(),
});
export const CheckInput = z.union([FileSetAddedEvent, DirectRequest]);
export type CheckInput = z.infer<typeof CheckInput>;

export interface CheckConfig {
  /** `cdl-<stage>`. */
  readonly jobPrefix: string;
  readonly language: string;
  readonly mastersBucket: string;
  readonly transcriptsBucket: string;
}

/** What Check hands the workflow: the job to start, or why there is none. */
export type CheckResult =
  | { readonly decision: 'skip'; readonly fileSetId: string; readonly reason: SkipReason }
  | {
      readonly decision: 'transcribe';
      readonly fileSetId: string;
      readonly transcriptId: string;
      readonly jobName: string;
      readonly languageCode: string;
      readonly mediaUri: string;
      readonly mediaFormat: string;
      readonly outputBucket: string;
      /** A folder: Transcribe writes `<jobName>.json` and `<jobName>.vtt` in it. */
      readonly outputKey: string;
      /** The JSON Collect reads. */
      readonly rawKey: string;
    };

export interface CheckDeps {
  readonly db: Executor;
  readonly config: CheckConfig;
  readonly logger: Pick<Logger, 'info'>;
}

/** Check: decide, and for a job, record the pending transcript first. */
export async function checkFileSet(deps: CheckDeps, input: unknown): Promise<CheckResult> {
  const parsed = CheckInput.parse(input);
  const given =
    'detail' in parsed
      ? { fileSetId: parsed.detail.fileSetId, batchId: parsed.detail.batchId }
      : parsed;
  const { fileSetId } = given;
  const { config } = deps;
  const source = await transcriptionSource(deps.db, fileSetId, given.batchId);
  const decision = decideTranscription(source, {
    language: config.language,
    request: 'request' in given ? given.request : undefined,
    retryFailed: 'retryFailed' in given ? given.retryFailed : undefined,
  });
  const skip = (reason: SkipReason): CheckResult => {
    deps.logger.info('Not transcribing', { fileSetId, reason });
    return { decision: 'skip', fileSetId, reason };
  };
  if (decision.decision === 'skip') return skip(decision.reason);
  // decideTranscription only transcribes a file set with a digest and a master.
  const sha256 = source?.sha256 ?? '';
  const masterKey = source?.masterKey ?? '';
  const jobName = transcriptionJobName(config.jobPrefix, fileSetId, sha256, decision.version);
  const begun = await beginTranscript(deps.db, {
    fileSetId,
    language: config.language,
    mediaSha256: sha256,
    version: decision.version,
    jobName,
    requestedBy: decision.requestedBy,
  });
  if (begun === undefined) return skip('changed');
  const outputKey = transcriptPrefix(fileSetId);
  deps.logger.info('Transcribing', { fileSetId, jobName, transcriptId: begun.id });
  return {
    decision: 'transcribe',
    fileSetId,
    transcriptId: begun.id,
    jobName,
    languageCode: config.language,
    mediaUri: `s3://${config.mastersBucket}/${masterKey}`,
    mediaFormat: decision.mediaFormat,
    outputBucket: config.transcriptsBucket,
    outputKey,
    rawKey: `${outputKey}${jobName}.json`,
  };
}
