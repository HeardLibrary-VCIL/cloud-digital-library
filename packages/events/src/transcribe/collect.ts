import type { Logger } from '@aws-lambda-powertools/logger';
import { recordTranscript, type Database, type TranscriptOutcome } from '@cdl/db';
import { z } from 'zod';
import type { Nudge } from '../nudge.js';
import { chunkTranscript, TranscribeOutput } from './chunk.js';

/**
 * TranscribeFileSet's Collect step (S2; design report §4): reads the finished job's JSON, cuts it
 * into windows (recipe `av-60s-v1`) and stores the transcript, its windows and a
 * `transcript-updated` outbox row in one transaction, then nudges the relay; or, after a failed
 * job, records the failure. A job whose transcript was replaced meanwhile (a newer master) is
 * stale and writes nothing.
 */

/** The fields of Check's result Collect needs. */
const Job = z.object({
  fileSetId: z.uuid(),
  transcriptId: z.uuid(),
  jobName: z.string().min(1),
  outputBucket: z.string().min(1),
  rawKey: z.string().min(1),
});

export const CollectInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('collect'), check: Job }),
  z.object({
    action: z.literal('fail'),
    check: Job,
    /**
     * The state at the failure: `error` ({Error, Cause}) after a failed step, or `job` (the
     * GetTranscriptionJob result) after Transcribe reported FAILED.
     */
    state: z
      .object({
        error: z.object({ Error: z.string().optional(), Cause: z.string().optional() }).optional(),
        job: z
          .object({ details: z.object({ FailureReason: z.string().optional() }).loose() })
          .optional(),
      })
      .loose(),
  }),
]);
export type CollectInput = z.infer<typeof CollectInput>;

export interface CollectDeps {
  readonly db: Database;
  /** The text of an object (the job's JSON). */
  readonly readObject: (bucket: string, key: string) => Promise<string>;
  readonly nudge: Nudge;
  readonly logger: Pick<Logger, 'info' | 'warn'>;
}

export interface CollectResult {
  readonly result: 'stored' | 'stale';
  readonly status: TranscriptOutcome['status'];
  readonly windows: number;
  readonly changedWindows: number;
}

function failureOf(input: Extract<CollectInput, { action: 'fail' }>) {
  const reason = input.state.job?.details.FailureReason;
  if (reason !== undefined) return { code: 'transcribe-failed', message: reason.slice(0, 500) };
  const error = input.state.error;
  return {
    code: 'workflow-failed',
    message: [error?.Error, error?.Cause].filter(Boolean).join(': ').slice(0, 500) || 'unknown',
  };
}

export async function collectTranscript(deps: CollectDeps, input: unknown): Promise<CollectResult> {
  const parsed = CollectInput.parse(input);
  const { check } = parsed;
  let outcome: TranscriptOutcome;
  if (parsed.action === 'fail') {
    outcome = { status: 'failed', error: failureOf(parsed) };
  } else {
    const output = TranscribeOutput.parse(
      JSON.parse(await deps.readObject(check.outputBucket, check.rawKey)),
    );
    const chunked = chunkTranscript(output);
    outcome = chunked.noSpeech
      ? { status: 'no-speech', confidence: chunked.confidence, rawKey: check.rawKey }
      : {
          status: 'complete',
          windows: chunked.windows,
          confidence: chunked.confidence,
          rawKey: check.rawKey,
        };
  }
  const written = await recordTranscript(deps.db, {
    transcriptId: check.transcriptId,
    jobName: check.jobName,
    outcome,
    actor: 'transcribe',
  });
  const result: CollectResult = { ...written, status: outcome.status };
  if (written.result === 'stale') {
    deps.logger.warn('Transcript replaced meanwhile; nothing stored', {
      fileSetId: check.fileSetId,
      jobName: check.jobName,
    });
    return result;
  }
  deps.logger.info('Transcript stored', { fileSetId: check.fileSetId, ...result });
  await deps.nudge();
  return result;
}
