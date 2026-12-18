import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { resolveBatchProcessing, type BatchProcessingOptions } from './batches.js';
import { rowsOf, type Database, type Executor } from './client.js';
import { vectorLiteral, type EmbeddingError } from './content-embeddings.js';
import { appendOutbox } from './outbox.js';
import {
  ingestBatches,
  mediaTranscripts,
  works,
  type MediaKind,
  type TranscriptStatus,
  type TranscriptWord,
} from './schema.js';
import { jsonValue } from './search.js';

/**
 * The transcription repository (S2): what the TranscribeFileSet workflow reads to decide, the
 * transcript row it keeps per file set, language and source, the windows (`content_chunks`) it
 * writes from Transcribe's words, and the windows' text vectors the content embedder stores.
 */

/** How a transcript is made: Amazon Transcribe batch, standard model, VTT subtitles. */
export const TRANSCRIBE_RECIPE = 'transcribe-v1';
/** Its short form in job names (`cdl-<stage>-<file set>-<sha8>-tv1-<attempt>`). */
export const TRANSCRIBE_RECIPE_TAG = 'tv1';
/** How a transcript is cut into windows: sentence-aligned ~60 s, one sentence of overlap. */
export const TRANSCRIPT_CHUNK_RECIPE = 'av-60s-v1';

/** The window's identity: `sha256(recipe | text)`. */
export function chunkContentHash(text: string, recipe: string = TRANSCRIPT_CHUNK_RECIPE): string {
  return createHash('sha256').update(`${recipe}|${text}`).digest('hex');
}

/** A window vector's identity: the model and the window's own hash. */
export function transcriptEmbeddingHash(model: string, chunkHash: string): string {
  return createHash('sha256').update(`${model}|${chunkHash}`).digest('hex');
}

const transcriptEmbeddingHashSql = (model: string, chunkHash: ReturnType<typeof sql>) =>
  sql`encode(sha256(convert_to(${`${model}|`} || ${chunkHash}, 'UTF8')), 'hex')`;

/** A transcript of the file set as Check sees it. */
export interface ExistingTranscript {
  readonly id: string;
  readonly language: string;
  readonly source: string;
  readonly status: TranscriptStatus;
  readonly mediaSha256: string;
  readonly recipe: string;
  readonly version: number;
  readonly jobName: string | null;
}

/** What TranscribeFileSet's Check step decides from. */
export interface TranscriptionSource {
  readonly fileSetId: string;
  readonly workId: string;
  readonly role: string;
  readonly mediaKind: MediaKind | null;
  readonly status: string;
  readonly sha256: string | null;
  readonly mime: string | null;
  readonly size: number | null;
  readonly masterKey: string | null;
  readonly durationMs: number | null;
  /** Audio tracks the probe step found; null when it recorded none. */
  readonly audioTracks: number | null;
  /** The batch's resolved processing options; null when the file set came from no batch. */
  readonly batch: {
    readonly id: string;
    readonly processing: BatchProcessingOptions;
    readonly approvedBy: string | null;
  } | null;
  /** The file set's transcripts from Transcribe, any language. */
  readonly transcripts: readonly ExistingTranscript[];
}

interface SourceRow {
  id: string;
  work_id: string;
  role: string;
  media_kind: MediaKind | null;
  status: string;
  sha256: string | null;
  mime: string | null;
  size: number | string | null;
  master_key: string | null;
  duration_ms: number | null;
  audio_tracks: number | null;
}

/** The file set, its batch (when `batchId` names one) and its transcripts; undefined if gone. */
export async function transcriptionSource(
  db: Executor,
  fileSetId: string,
  batchId?: string,
): Promise<TranscriptionSource | undefined> {
  const [row] = rowsOf<SourceRow>(
    await db.execute(sql`
      select f.id, f.work_id, f.role, f.media_kind, f.status, f.sha256, f.mime, f.size,
        f.master_key, f.duration_ms, (f.media ->> 'audioTracks')::int as audio_tracks
      from file_sets as f where f.id = ${fileSetId}::uuid`),
  );
  if (row === undefined) return undefined;
  const [batch] =
    batchId === undefined
      ? []
      : await db
          .select({
            id: ingestBatches.id,
            processing: ingestBatches.processing,
            approvedBy: ingestBatches.approvedBy,
          })
          .from(ingestBatches)
          .where(eq(ingestBatches.id, batchId));
  const transcripts = await db
    .select({
      id: mediaTranscripts.id,
      language: mediaTranscripts.language,
      source: mediaTranscripts.source,
      status: mediaTranscripts.status,
      mediaSha256: mediaTranscripts.mediaSha256,
      recipe: mediaTranscripts.recipe,
      version: mediaTranscripts.version,
      jobName: mediaTranscripts.jobName,
    })
    .from(mediaTranscripts)
    .where(
      and(eq(mediaTranscripts.fileSetId, fileSetId), eq(mediaTranscripts.source, 'transcribe')),
    )
    .orderBy(mediaTranscripts.language);
  return {
    fileSetId: row.id,
    workId: row.work_id,
    role: row.role,
    mediaKind: row.media_kind,
    status: row.status,
    sha256: row.sha256,
    mime: row.mime,
    size: row.size === null ? null : Number(row.size),
    masterKey: row.master_key,
    durationMs: row.duration_ms,
    audioTracks: row.audio_tracks,
    batch:
      batch === undefined
        ? null
        : {
            id: batch.id,
            processing: resolveBatchProcessing(jsonValue(batch.processing) as object),
            approvedBy: batch.approvedBy,
          },
    transcripts,
  };
}

export interface BeginTranscript {
  readonly fileSetId: string;
  readonly language: string;
  readonly mediaSha256: string;
  readonly version: number;
  readonly jobName: string;
  readonly requestedBy: string;
}

/**
 * Records that a Transcribe job runs for the file set's master: its transcript row (one per file
 * set, language and source) becomes `pending` with the job's name and version. Windows of an
 * earlier run stay until the job's results replace them. Undefined when the file set is gone or
 * its master changed since Check read it.
 */
export async function beginTranscript(
  db: Executor,
  begin: BeginTranscript,
): Promise<{ readonly id: string; readonly version: number } | undefined> {
  const rows = rowsOf<{ id: string; version: number }>(
    await db.execute(sql`
      insert into media_transcripts as t
        (work_id, file_set_id, language, source, status, media_sha256, version, recipe,
         job_name, requested_by)
      select f.work_id, f.id, ${begin.language}, 'transcribe', 'pending', ${begin.mediaSha256},
        ${begin.version}, ${TRANSCRIBE_RECIPE}, ${begin.jobName}, ${begin.requestedBy}
      from file_sets as f
      where f.id = ${begin.fileSetId}::uuid and f.sha256 = ${begin.mediaSha256}
      on conflict (file_set_id, language, source) do update set
        status = 'pending',
        media_sha256 = excluded.media_sha256,
        version = excluded.version,
        recipe = excluded.recipe,
        job_name = excluded.job_name,
        requested_by = excluded.requested_by,
        error = null,
        updated_at = now()
      returning t.id, t.version`),
  );
  return rows[0];
}

/** One window of a transcript, as the chunker cuts it. */
export interface TranscriptWindow {
  readonly seq: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words: readonly TranscriptWord[];
  /** `chunkContentHash(text)`. */
  readonly contentHash: string;
}

/** What a finished Transcribe job left: windows, `no-speech`, or a failure. */
export type TranscriptOutcome =
  | {
      readonly status: 'complete';
      readonly windows: readonly TranscriptWindow[];
      readonly confidence: number | null;
      readonly rawKey: string;
    }
  | { readonly status: 'no-speech'; readonly confidence: number | null; readonly rawKey: string }
  | { readonly status: 'failed'; readonly error: EmbeddingError };

export interface TranscriptWrite {
  readonly transcriptId: string;
  /** The job the outcome is from: a newer job of the same transcript makes it stale. */
  readonly jobName: string;
  readonly outcome: TranscriptOutcome;
  readonly actor: string;
}

export interface TranscriptWriteResult {
  /** `stale`: the transcript is gone, another job replaced this one, or the master changed. */
  readonly result: 'stored' | 'stale';
  readonly windows: number;
  /** Windows whose text changed (or are new): the ones the embedder has to embed. */
  readonly changedWindows: number;
}

/** Windows per statement: each carries its words, so a page stays well under the Data API's limits. */
const WINDOW_PAGE = 20;

/**
 * Stores a finished job in one transaction: the transcript's status, its windows (upserted by
 * seq, so an unchanged window keeps its id and its vector; a changed window loses its vectors;
 * windows past the new end go) and a `work.changed` / `transcript-updated` outbox row. Nothing is
 * written when the outcome is stale.
 */
export async function recordTranscript(
  db: Database,
  write: TranscriptWrite,
): Promise<TranscriptWriteResult> {
  return db.transaction(async (tx) => {
    const [current] = rowsOf<{ work_id: string; file_set_id: string; fresh: boolean }>(
      await tx.execute(sql`
        select t.work_id, t.file_set_id,
          (t.job_name = ${write.jobName} and f.sha256 = t.media_sha256) as fresh
        from media_transcripts as t join file_sets as f on f.id = t.file_set_id
        where t.id = ${write.transcriptId}::uuid
        for update of t`),
    );
    if (!current?.fresh) {
      return { result: 'stale', windows: 0, changedWindows: 0 };
    }
    const { outcome } = write;
    const windows = outcome.status === 'complete' ? outcome.windows : [];
    await tx
      .update(mediaTranscripts)
      .set({
        status: outcome.status,
        confidence: outcome.status === 'failed' ? null : outcome.confidence,
        rawKey: outcome.status === 'failed' ? null : outcome.rawKey,
        error: outcome.status === 'failed' ? outcome.error : null,
        updatedAt: sql`now()`,
      })
      .where(eq(mediaTranscripts.id, write.transcriptId));

    let changedWindows = 0;
    for (let i = 0; i < windows.length; i += WINDOW_PAGE) {
      const page = windows.slice(i, i + WINDOW_PAGE).map((w) => ({
        seq: w.seq,
        start_ms: w.startMs,
        end_ms: w.endMs,
        text: w.text,
        words: w.words,
        content_hash: w.contentHash,
      }));
      const json = JSON.stringify(page);
      // New windows and windows of other text: what the embedder will have to embed.
      const [counted] = rowsOf<{ n: number }>(
        await tx.execute(sql`
          select count(*)::int as n
          from jsonb_to_recordset(${json}::jsonb) as w(seq int, content_hash text)
          left join content_chunks as c
            on c.transcript_id = ${write.transcriptId}::uuid
              and c.recipe = ${TRANSCRIPT_CHUNK_RECIPE} and c.seq = w.seq
          where c.content_hash is distinct from w.content_hash`),
      );
      changedWindows += counted?.n ?? 0;
      // A window whose text changed loses its vectors before the text changes under them.
      await tx.execute(sql`
        delete from content_embeddings as e
        using content_chunks as c,
          jsonb_to_recordset(${json}::jsonb) as w(seq int, content_hash text)
        where e.chunk_id = c.id and c.transcript_id = ${write.transcriptId}::uuid
          and c.recipe = ${TRANSCRIPT_CHUNK_RECIPE} and c.seq = w.seq
          and c.content_hash <> w.content_hash`);
      await tx.execute(sql`
        insert into content_chunks as c
          (work_id, file_set_id, transcript_id, page, start_ms, end_ms, seq, recipe, text,
           words, content_hash)
        select ${current.work_id}::uuid, ${current.file_set_id}::uuid,
          ${write.transcriptId}::uuid, null, w.start_ms, w.end_ms, w.seq,
          ${TRANSCRIPT_CHUNK_RECIPE}, w.text, w.words, w.content_hash
        from jsonb_to_recordset(${json}::jsonb)
          as w(seq int, start_ms int, end_ms int, text text, words jsonb, content_hash text)
        on conflict (file_set_id, transcript_id, page, recipe, seq) do update set
          start_ms = excluded.start_ms,
          end_ms = excluded.end_ms,
          text = excluded.text,
          words = excluded.words,
          content_hash = excluded.content_hash,
          updated_at = now()
        where c.content_hash is distinct from excluded.content_hash
          or c.start_ms is distinct from excluded.start_ms
          or c.end_ms is distinct from excluded.end_ms
          or c.words is distinct from excluded.words`);
    }
    // Windows past the new end (or all of them, for no speech or a failure) go, with their vectors.
    await tx.execute(sql`
      delete from content_chunks
      where transcript_id = ${write.transcriptId}::uuid and recipe = ${TRANSCRIPT_CHUNK_RECIPE}
        and seq >= ${windows.length}`);

    const [work] = await tx
      .select({ version: works.version })
      .from(works)
      .where(eq(works.id, current.work_id));
    await appendOutbox(tx, {
      eventType: 'work.changed',
      id: current.work_id,
      version: work?.version ?? 1,
      change: 'transcript-updated',
      actor: write.actor,
      fileSetId: current.file_set_id,
      transcriptId: write.transcriptId,
    });
    return { result: 'stored', windows: windows.length, changedWindows };
  });
}

/** A transcript window as the embedder sees it. */
export interface TranscriptChunkToEmbed {
  readonly chunkId: number;
  readonly text: string;
  readonly contentHash: string;
}

/**
 * Windows of a complete transcript without a current vector for `model`, in seq order: no row,
 * or a row of other text. A recorded refusal counts as current unless `retryRefused`.
 */
export async function transcriptChunksToEmbed(
  db: Executor,
  options: {
    readonly transcriptId: string;
    readonly model: string;
    readonly limit: number;
    readonly retryRefused?: boolean;
  },
): Promise<TranscriptChunkToEmbed[]> {
  const rows = rowsOf<{ id: number | string; text: string; content_hash: string }>(
    await db.execute(sql`
      select c.id, c.text, c.content_hash
      from content_chunks as c
      join media_transcripts as t on t.id = c.transcript_id
      where c.transcript_id = ${options.transcriptId}::uuid
        and c.recipe = ${TRANSCRIPT_CHUNK_RECIPE} and t.status = 'complete'
        and not exists (
          select 1 from content_embeddings as e
          where e.chunk_id = c.id and e.model = ${options.model}
            and e.content_hash = ${transcriptEmbeddingHashSql(options.model, sql`c.content_hash`)}
            ${options.retryRefused === true ? sql`and e.embedding is not null` : sql``}
        )
      order by c.seq
      limit ${options.limit}`),
  );
  return rows.map((row) => ({
    chunkId: Number(row.id),
    text: row.text,
    contentHash: row.content_hash,
  }));
}

export interface TranscriptEmbeddingWrite {
  readonly chunkId: number;
  /** The window's hash the vector was computed from: the write's guard. */
  readonly contentHash: string;
  readonly model: string;
  readonly outcome: { readonly embedding: readonly number[] } | { readonly error: EmbeddingError };
}

/**
 * Stores one window's vector (or refusal) for its model, replacing the previous one. Writes
 * nothing, and returns false, when the window is gone or its text changed since it was read.
 */
export async function upsertTranscriptEmbedding(
  db: Executor,
  write: TranscriptEmbeddingWrite,
): Promise<boolean> {
  const embedding = 'embedding' in write.outcome ? vectorLiteral(write.outcome.embedding) : null;
  const error = 'error' in write.outcome ? JSON.stringify(write.outcome.error) : null;
  const rows = rowsOf<{ id: number }>(
    await db.execute(sql`
      insert into content_embeddings as e
        (work_id, file_set_id, page, seq, chunk_id, kind, model, recipe, content_hash,
         embedding, error)
      select c.work_id, c.file_set_id, null, c.seq, c.id, 'transcript', ${write.model}, c.recipe,
        ${transcriptEmbeddingHash(write.model, write.contentHash)}, ${embedding}::halfvec,
        ${error}::jsonb
      from content_chunks as c
      where c.id = ${write.chunkId} and c.content_hash = ${write.contentHash}
      -- The window rows' unique index (0020: rows with a chunk).
      on conflict (chunk_id, model) where chunk_id is not null do update set
        seq = excluded.seq,
        recipe = excluded.recipe,
        content_hash = excluded.content_hash,
        embedding = excluded.embedding,
        error = excluded.error,
        updated_at = now()
      returning e.id`),
  );
  return rows.length > 0;
}
