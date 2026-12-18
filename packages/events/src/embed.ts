import type { Logger } from '@aws-lambda-powertools/logger';
import {
  imageEmbeddingSources,
  needsImageEmbedding,
  transcriptChunksToEmbed,
  upsertImageEmbedding,
  upsertTranscriptEmbedding,
  type EmbeddingError,
  type Executor,
} from '@cdl/db';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { z } from 'zod';
import { EVENT_SOURCE, type ImageSize } from './layout.js';

/**
 * The content embedder (S14a, ADR 0040): when ingest finishes a file set
 * (`work.changed` / `file-set-added` on the stage bus, through its SQS queue), it renders the
 * image through IIIF (`!1024,1024` JPEG), embeds it with Nova Multimodal Embeddings and stores
 * the vector in `content_embeddings`. Metadata is never embedded (project lead, 2026-10-27).
 *
 * Idempotent: the stored row's hash (recipe, model, master digest) decides whether there is
 * anything to do, so duplicates and replays never call the model, and the write is guarded by
 * the master's digest so a late event never stores a vector of a replaced master.
 *
 * Transcripts (S2): `work.changed` / `transcript-updated` events embed each window of the
 * transcript that has no current vector, as text with Nova MME (`GENERIC_INDEX`, 1,024-d), one
 * row per window (`chunk_id`). The row's hash is the model and the window's own hash, so a replay
 * or an unchanged re-run embeds nothing. A transcript that does not finish within the function's
 * time leaves a continuation message on the embedder's queue.
 */

/**
 * The input itself was refused (no pyramid, an image the model rejects): stored as the file
 * set's outcome and not retried until its master changes.
 */
export class RefusedInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RefusedInputError';
    this.code = code;
  }

  toEmbeddingError(): EmbeddingError {
    return { code: this.code, message: this.message.slice(0, 500) };
  }
}

/** The JPEG the embedder sends for a file set, given its pixel size if recorded. */
export interface ImageSource {
  jpeg(image: { readonly fileSetId: string } & ImageSize): Promise<Uint8Array>;
}

/** An image embedding model. */
export interface ImageEmbedder {
  /** Key of the model's rows, e.g. `nova-mme-3072`. */
  readonly model: string;
  readonly dimension: number;
  embed(jpeg: Uint8Array): Promise<number[]>;
}

/** A text embedding model (transcript windows). */
export interface TextEmbedder {
  /** Key of the model's rows, e.g. `nova-mme-1024`. */
  readonly model: string;
  readonly dimension: number;
  embed(text: string): Promise<number[]>;
}

export interface EmbedDeps {
  readonly db: Executor;
  readonly images: ImageSource;
  readonly embedder: ImageEmbedder;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Transcript windows' model; without it `transcript-updated` events are acknowledged unread. */
  readonly texts?: TextEmbedder;
  /** Milliseconds left in this invocation (transcripts stop in time and continue later). */
  readonly remainingMs?: () => number;
  /** Continues transcripts this invocation ran out of time for (a new invocation). */
  readonly continueTranscripts?: (transcriptIds: readonly string[]) => Promise<void>;
}

export type EmbedResult =
  /** A vector was stored. */
  | 'embedded'
  /** The input was refused; the refusal was stored. */
  | 'refused'
  /** The stored row is current: nothing to do. */
  | 'current'
  /** Not an embeddable image (preservation file, AV, PDF, unfinished ingest) or gone. */
  | 'skipped'
  /** The master changed while embedding; the newer master's own event embeds it. */
  | 'stale'
  /** Failed for a reason worth retrying (throttling, the image service, the database). */
  | 'retry';

/**
 * Embeds what the file sets need, one at a time (Bedrock's per-minute quota is small);
 * `retryRefused` also re-embeds file sets whose current row is a refusal.
 */
export async function embedFileSets(
  deps: EmbedDeps,
  fileSetIds: readonly string[],
  options: { readonly retryRefused?: boolean } = {},
): Promise<Map<string, EmbedResult>> {
  const { embedder } = deps;
  const results = new Map<string, EmbedResult>(fileSetIds.map((id) => [id, 'skipped']));
  const sources = await imageEmbeddingSources(deps.db, [...new Set(fileSetIds)], embedder.model);
  for (const source of sources) {
    if (!source.embeddable || source.sha256 === null) continue;
    if (!needsImageEmbedding(source, embedder.model, options)) {
      results.set(source.fileSetId, 'current');
      continue;
    }
    const sha256 = source.sha256;
    try {
      let outcome: { embedding: number[] } | { error: EmbeddingError };
      try {
        const vector = await embedder.embed(await deps.images.jpeg(source));
        if (vector.length !== embedder.dimension) {
          throw new Error(`${embedder.model} returned ${vector.length} dimensions`);
        }
        outcome = { embedding: vector };
      } catch (error) {
        if (!(error instanceof RefusedInputError)) throw error;
        deps.logger.warn('Image not embeddable', {
          fileSetId: source.fileSetId,
          code: error.code,
          message: error.message,
        });
        outcome = { error: error.toEmbeddingError() };
      }
      const written = await upsertImageEmbedding(deps.db, {
        fileSetId: source.fileSetId,
        sha256,
        model: embedder.model,
        outcome,
      });
      results.set(
        source.fileSetId,
        !written ? 'stale' : 'error' in outcome ? 'refused' : 'embedded',
      );
    } catch (error) {
      deps.logger.error('Embedding failed; it will be retried', {
        fileSetId: source.fileSetId,
        error,
      });
      results.set(source.fileSetId, 'retry');
    }
  }
  return results;
}

export type TranscriptEmbedResult =
  /** Every window that needed one now has a vector (or a recorded refusal). */
  | 'embedded'
  /** Nothing to do: every window is current, or the transcript has none (or is gone). */
  | 'current'
  /** Time ran out: the rest is for a continuation. */
  | 'partial'
  /** Failed for a reason worth retrying (throttling, the database). */
  | 'retry';

/** Windows read per query. */
const CHUNK_PAGE = 25;
/** Stop starting windows when less time than this is left (one Nova call takes ~0.3 s). */
export const TRANSCRIPT_TIME_RESERVE_MS = 20_000;

/**
 * Embeds the windows of each transcript that lack a current vector for `deps.texts`, in seq
 * order, one at a time, until done or until less than `TRANSCRIPT_TIME_RESERVE_MS` is left.
 */
export async function embedTranscripts(
  deps: EmbedDeps,
  transcriptIds: readonly string[],
): Promise<Map<string, TranscriptEmbedResult>> {
  const results = new Map<string, TranscriptEmbedResult>();
  const texts = deps.texts;
  if (texts === undefined) return results;
  const remaining = deps.remainingMs ?? (() => Number.POSITIVE_INFINITY);
  for (const transcriptId of new Set(transcriptIds)) {
    let embedded = 0;
    let result: TranscriptEmbedResult | undefined;
    const attempted = new Set<string>();
    try {
      while (result === undefined) {
        if (remaining() < TRANSCRIPT_TIME_RESERVE_MS) {
          result = 'partial';
          break;
        }
        const chunks = (
          await transcriptChunksToEmbed(deps.db, {
            transcriptId,
            model: texts.model,
            limit: CHUNK_PAGE,
          })
        ).filter((chunk) => !attempted.has(`${String(chunk.chunkId)}|${chunk.contentHash}`));
        if (chunks.length === 0) {
          result = embedded > 0 ? 'embedded' : 'current';
          break;
        }
        for (const chunk of chunks) {
          if (remaining() < TRANSCRIPT_TIME_RESERVE_MS) {
            result = 'partial';
            break;
          }
          attempted.add(`${String(chunk.chunkId)}|${chunk.contentHash}`);
          let outcome: { embedding: number[] } | { error: EmbeddingError };
          try {
            const vector = await texts.embed(chunk.text);
            if (vector.length !== texts.dimension) {
              throw new Error(`${texts.model} returned ${String(vector.length)} dimensions`);
            }
            outcome = { embedding: vector };
          } catch (error) {
            if (!(error instanceof RefusedInputError)) throw error;
            deps.logger.warn('Transcript window not embeddable', {
              transcriptId,
              chunkId: chunk.chunkId,
              code: error.code,
              message: error.message,
            });
            outcome = { error: error.toEmbeddingError() };
          }
          // False when the window changed or went meanwhile: its own event embeds the new text.
          if (
            await upsertTranscriptEmbedding(deps.db, {
              chunkId: chunk.chunkId,
              contentHash: chunk.contentHash,
              model: texts.model,
              outcome,
            })
          ) {
            embedded += 1;
          }
        }
      }
    } catch (error) {
      deps.logger.error('Transcript embedding failed; it will be retried', {
        transcriptId,
        error,
      });
      result = 'retry';
    }
    results.set(transcriptId, result);
  }
  return results;
}

/** The parts of the bus events the embedder reads (an EventBridge event as the SQS body). */
const FileSetAdded = z.object({
  source: z.literal(EVENT_SOURCE),
  'detail-type': z.literal('work.changed'),
  detail: z.object({
    change: z.literal('file-set-added'),
    fileSetId: z.uuid(),
  }),
});
/** The embedder's own message for the rest of a transcript that ran out of time. */
const TranscriptContinuation = z.strictObject({
  transcriptContinuation: z.strictObject({ transcriptId: z.uuid() }),
});

export function transcriptContinuationBody(transcriptId: string): string {
  return JSON.stringify({ transcriptContinuation: { transcriptId } });
}

const TranscriptUpdated = z.object({
  source: z.literal(EVENT_SOURCE),
  'detail-type': z.literal('work.changed'),
  detail: z.object({
    change: z.literal('transcript-updated'),
    transcriptId: z.uuid(),
  }),
});

/**
 * One SQS batch: every `file-set-added` event is embedded once per file set and every
 * `transcript-updated` event once per transcript; messages that failed retryably are reported
 * back (partial batch response) so SQS redelivers them and, after five receives, moves them to
 * the dead-letter queue. A transcript that ran out of time is continued by a new invocation and
 * its messages acknowledged. Other messages are acknowledged.
 */
export async function handleEmbedEvents(
  deps: EmbedDeps,
  event: Pick<SQSEvent, 'Records'>,
): Promise<SQSBatchResponse> {
  const messagesOf = new Map<string, string[]>();
  const transcriptMessages = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, messageId: string) => {
    map.set(key, [...(map.get(key) ?? []), messageId]);
  };
  for (const record of event.Records) {
    let body: unknown;
    try {
      body = JSON.parse(record.body);
    } catch {
      body = undefined;
    }
    const fileSet = FileSetAdded.safeParse(body);
    if (fileSet.success) {
      add(messagesOf, fileSet.data.detail.fileSetId, record.messageId);
      continue;
    }
    const transcript = TranscriptUpdated.safeParse(body);
    const continued = TranscriptContinuation.safeParse(body);
    const transcriptId = transcript.success
      ? transcript.data.detail.transcriptId
      : continued.data?.transcriptContinuation.transcriptId;
    if (transcriptId !== undefined && deps.texts !== undefined) {
      add(transcriptMessages, transcriptId, record.messageId);
      continue;
    }
    deps.logger.warn('Ignoring a message that is not an event the embedder reads', {
      messageId: record.messageId,
    });
  }
  const failed: string[] = [];
  if (messagesOf.size > 0) {
    let results: Map<string, EmbedResult> | undefined;
    try {
      results = await embedFileSets(deps, [...messagesOf.keys()]);
    } catch (error) {
      // The database itself failed (not one file set): retry the whole batch.
      deps.logger.error('Embedding batch failed; it will be retried', { error });
    }
    if (results === undefined) {
      failed.push(...[...messagesOf.values()].flat());
    } else {
      const tally: Partial<Record<EmbedResult, number>> = {};
      for (const result of results.values()) tally[result] = (tally[result] ?? 0) + 1;
      deps.logger.info('Embedded file sets', { ...tally });
      for (const [fileSetId, ids] of messagesOf) {
        if (results.get(fileSetId) === 'retry') failed.push(...ids);
      }
    }
  }
  if (transcriptMessages.size > 0) {
    const results = await embedTranscripts(deps, [...transcriptMessages.keys()]);
    const tally: Partial<Record<TranscriptEmbedResult, number>> = {};
    for (const result of results.values()) tally[result] = (tally[result] ?? 0) + 1;
    deps.logger.info('Embedded transcripts', { ...tally });
    const partial = [...results].filter(([, r]) => r === 'partial').map(([id]) => id);
    let continued = partial.length === 0;
    if (!continued) {
      try {
        await (deps.continueTranscripts?.(partial) ??
          Promise.reject(new Error('no continuation configured')));
        continued = true;
      } catch (error) {
        deps.logger.error('Could not continue transcripts; they will be retried', { error });
      }
    }
    for (const [transcriptId, ids] of transcriptMessages) {
      const result = results.get(transcriptId);
      if (result === 'retry' || (result === 'partial' && !continued)) failed.push(...ids);
    }
  }
  return { batchItemFailures: failed.map((id) => ({ itemIdentifier: id })) };
}
