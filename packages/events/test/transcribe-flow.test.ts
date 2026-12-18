import {
  contentChunks,
  contentEmbeddings,
  fileSets,
  ingestBatches,
  mediaTranscripts,
  outbox,
  workDocuments,
  works,
  type Database,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { and, asc, eq, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkFileSet,
  chunkTranscript,
  collectTranscript,
  handleEmbedEvents,
  RefusedInputError,
  TranscribeOutput,
  transcriptContinuationBody,
  type CheckConfig,
  type EmbedDeps,
  type TextEmbedder,
} from '../src/index.js';
import { addImage, digest, fileSetAddedMessage, silentLogger, unit } from './fixtures.js';

/**
 * TranscribeFileSet end to end on PGlite (S2): Check records the pending transcript, Collect
 * stores the fixture's windows with a `transcript-updated` outbox row, and the content embedder
 * stores one 1,024-d text vector per window, none again on a replay.
 */

const FIXTURE = readFileSync(join(import.meta.dirname, 'fixtures/transcribe-output.json'), 'utf8');
const WINDOWS = chunkTranscript(TranscribeOutput.parse(JSON.parse(FIXTURE))).windows.length;

const config: CheckConfig = {
  jobPrefix: 'cdl-dev-x',
  language: 'en-US',
  mastersBucket: 'cdl-dev-x-masters',
  transcriptsBucket: 'cdl-dev-x-derivatives',
};

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let count = 0;

/** A video work with one finished MP4 access file, from a batch that asked for transcription. */
async function addVideo(db: Database, options: { transcribe?: boolean } = {}) {
  const n = (count += 1);
  const [batch] = await db
    .insert(ingestBatches)
    .values({
      status: 'running',
      approvedBy: 'approver',
      processing: { transcribe: options.transcribe ?? true },
    })
    .returning();
  const [work] = await db
    .insert(works)
    .values({ accessionNumber: `tv-${String(n)}`, profileVersion: '0', workType: 'video' })
    .returning();
  if (!work || !batch) throw new Error('no work');
  await db.insert(workDocuments).values({ workId: work.id, doc: {}, isPublic: true });
  const sha256 = digest(5000 + n);
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId: work.id,
      role: 'A',
      rank: 1,
      accessionNumber: `tv-${String(n)}-1`,
      mediaKind: 'video',
      mime: 'video/mp4',
      size: 50_000_000,
      status: 'complete',
      sha256,
      masterKey: `masters/tv-${String(n)}.mp4`,
      durationMs: 377_000,
      media: { audioTracks: 1 },
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  return { workId: work.id, fileSetId: fileSet.id, sha256, batchId: batch.id };
}

/** The bus event that starts the workflow. */
const started = (video: { fileSetId: string; batchId: string }) => ({
  version: '0',
  source: 'cdl.db',
  'detail-type': 'work.changed',
  detail: {
    id: '0190a000-0000-7000-8000-000000000001',
    version: 1,
    change: 'file-set-added',
    actor: 'ingest',
    fileSetId: video.fileSetId,
    mediaKind: 'video',
    batchId: video.batchId,
  },
});

function collectDeps(db: Database, body = FIXTURE) {
  const reads: string[] = [];
  let nudges = 0;
  return {
    deps: {
      db,
      readObject: (bucket: string, key: string) => {
        reads.push(`s3://${bucket}/${key}`);
        return Promise.resolve(body);
      },
      nudge: () => {
        nudges += 1;
        return Promise.resolve();
      },
      logger: silentLogger,
    },
    reads,
    get nudges() {
      return nudges;
    },
  };
}

/** The embedder with a fake image path and a fake text model (one vector per text). */
function embedder(
  db: Database,
  behaviour: {
    readonly embed?: (text: string) => Promise<number[]>;
    readonly remainingMs?: () => number;
  } = {},
) {
  const texts: string[] = [];
  const continued: string[] = [];
  const model: TextEmbedder = {
    model: 'nova-mme-1024',
    dimension: 1024,
    embed: (text) => {
      texts.push(text);
      return behaviour.embed ? behaviour.embed(text) : Promise.resolve(unit(texts.length % 1000));
    },
  };
  const deps: EmbedDeps = {
    db,
    images: { jpeg: () => Promise.reject(new Error('no images here')) },
    embedder: { model: 'nova-mme-3072', dimension: 3072, embed: () => Promise.resolve([]) },
    texts: model,
    logger: silentLogger,
    continueTranscripts: (ids) => {
      continued.push(...ids);
      return Promise.resolve();
    },
    ...(behaviour.remainingMs ? { remainingMs: behaviour.remainingMs } : {}),
  };
  return { deps, texts, continued };
}

/** The relay's SQS delivery of the transcript's outbox row. */
async function transcriptMessages(transcriptId: string) {
  const rows = await t.db
    .select()
    .from(outbox)
    .where(sql`${outbox.payload} ->> 'transcriptId' = ${transcriptId}`)
    .orderBy(asc(outbox.id));
  return rows.map((row) => ({
    messageId: `o${String(row.id)}`,
    body: JSON.stringify({
      source: 'cdl.db',
      'detail-type': row.eventType,
      detail: { ...row.payload, outboxId: row.id },
    }),
  }));
}

async function vectorsOf(transcriptId: string) {
  return t.db
    .select({
      id: contentEmbeddings.id,
      chunkId: contentEmbeddings.chunkId,
      kind: contentEmbeddings.kind,
      model: contentEmbeddings.model,
      error: contentEmbeddings.error,
    })
    .from(contentEmbeddings)
    .innerJoin(contentChunks, eq(contentChunks.id, contentEmbeddings.chunkId))
    .where(eq(contentChunks.transcriptId, transcriptId))
    .orderBy(asc(contentChunks.seq));
}

async function transcribed(video: Awaited<ReturnType<typeof addVideo>>) {
  const check = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
  if (check.decision !== 'transcribe') throw new Error(`skipped: ${check.reason}`);
  const collect = collectDeps(t.db);
  const result = await collectTranscript(collect.deps, { action: 'collect', check });
  return { check, collect, result };
}

describe('Check', () => {
  it('records a pending transcript and hands the workflow the job, named by ids only', async () => {
    const video = await addVideo(t.db);
    const check = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    const jobName = `cdl-dev-x-${video.fileSetId}-${video.sha256.slice(0, 8)}-tv1-1`;
    const folder = `transcripts/${video.fileSetId.slice(0, 2)}/${video.fileSetId.slice(2, 4)}/${video.fileSetId.slice(4, 6)}/${video.fileSetId.slice(6, 8)}/${video.fileSetId}/`;
    expect(check).toEqual({
      decision: 'transcribe',
      fileSetId: video.fileSetId,
      transcriptId: expect.any(String) as unknown,
      jobName,
      languageCode: 'en-US',
      mediaUri: `s3://cdl-dev-x-masters/masters/tv-${String(count)}.mp4`,
      mediaFormat: 'mp4',
      outputBucket: 'cdl-dev-x-derivatives',
      outputKey: folder,
      rawKey: `${folder}${jobName}.json`,
    });
    const [row] = await t.db
      .select()
      .from(mediaTranscripts)
      .where(eq(mediaTranscripts.fileSetId, video.fileSetId));
    expect(row).toMatchObject({
      status: 'pending',
      language: 'en-US',
      source: 'transcribe',
      recipe: 'transcribe-v1',
      mediaSha256: video.sha256,
      version: 1,
      jobName,
      requestedBy: 'approver',
    });
    // A replay while the job runs names the same job (Start's conflict means "poll it").
    const again = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    expect(again).toMatchObject({ decision: 'transcribe', jobName });
  });

  it('skips a batch that did not ask, writing nothing', async () => {
    const video = await addVideo(t.db, { transcribe: false });
    expect(await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video))).toEqual({
      decision: 'skip',
      fileSetId: video.fileSetId,
      reason: 'batch-off',
    });
    expect(
      await t.db
        .select()
        .from(mediaTranscripts)
        .where(eq(mediaTranscripts.fileSetId, video.fileSetId)),
    ).toEqual([]);
    // An explicit request (a backfill) needs no batch setting.
    expect(
      await checkFileSet(
        { db: t.db, config, logger: silentLogger },
        { fileSetId: video.fileSetId, request: { by: 'editor', reason: 'backfill' } },
      ),
    ).toMatchObject({ decision: 'transcribe' });
  });

  it('rejects input that is neither its event nor a request', async () => {
    await expect(
      checkFileSet({ db: t.db, config, logger: silentLogger }, { fileSetId: 'x' }),
    ).rejects.toThrow();
  });
});

describe('Collect', () => {
  it('stores the windows with their words and one transcript-updated event, then nudges', async () => {
    const video = await addVideo(t.db);
    const { check, collect, result } = await transcribed(video);
    expect(collect.reads).toEqual([`s3://cdl-dev-x-derivatives/${check.rawKey}`]);
    expect(result).toEqual({
      result: 'stored',
      status: 'complete',
      windows: WINDOWS,
      changedWindows: WINDOWS,
    });
    expect(collect.nudges).toBe(1);
    const [row] = await t.db
      .select()
      .from(mediaTranscripts)
      .where(eq(mediaTranscripts.id, check.transcriptId));
    expect(row).toMatchObject({ status: 'complete', rawKey: check.rawKey, error: null });
    expect(row?.confidence).toBeGreaterThan(0.9);
    const chunks = await t.db
      .select()
      .from(contentChunks)
      .where(eq(contentChunks.transcriptId, check.transcriptId))
      .orderBy(asc(contentChunks.seq));
    expect(chunks).toHaveLength(WINDOWS);
    expect(chunks[0]).toMatchObject({
      workId: video.workId,
      fileSetId: video.fileSetId,
      page: null,
      seq: 0,
      recipe: 'av-60s-v1',
      startMs: 500,
    });
    expect(chunks[0]?.words[0]?.slice(0, 3)).toEqual([500, 780, 'More']);
    // The window text is searchable as work documents' text is.
    const [hit] = await t.db
      .select({ seq: contentChunks.seq })
      .from(contentChunks)
      .where(
        and(
          eq(contentChunks.transcriptId, check.transcriptId),
          sql`${contentChunks.search} @@ websearch_to_tsquery('english', 'cavities')`,
        ),
      )
      .orderBy(asc(contentChunks.seq))
      .limit(1);
    expect(hit?.seq).toBe(0);
    const events = await transcriptMessages(check.transcriptId);
    expect(events).toHaveLength(1);
    expect((JSON.parse(events[0]?.body ?? '{}') as { detail: unknown }).detail).toMatchObject({
      id: video.workId,
      change: 'transcript-updated',
      actor: 'transcribe',
      fileSetId: video.fileSetId,
      transcriptId: check.transcriptId,
    });
    // Check now finds it current.
    expect(
      await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video)),
    ).toMatchObject({ decision: 'skip', reason: 'current' });
  });

  it('records no speech (under five words) with no windows', async () => {
    const video = await addVideo(t.db);
    const check = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    if (check.decision !== 'transcribe') throw new Error('skipped');
    const silent = JSON.stringify({ results: { transcripts: [{ transcript: '' }], items: [] } });
    const result = await collectTranscript(collectDeps(t.db, silent).deps, {
      action: 'collect',
      check,
    });
    expect(result).toMatchObject({ result: 'stored', status: 'no-speech', windows: 0 });
    const [row] = await t.db
      .select()
      .from(mediaTranscripts)
      .where(eq(mediaTranscripts.id, check.transcriptId));
    expect(row?.status).toBe('no-speech');
    expect(
      await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video)),
    ).toMatchObject({ decision: 'skip', reason: 'current' });
  });

  it('records a failed job, which Check then leaves alone unless retried', async () => {
    const video = await addVideo(t.db);
    const check = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    if (check.decision !== 'transcribe') throw new Error('skipped');
    const result = await collectTranscript(collectDeps(t.db).deps, {
      action: 'fail',
      check,
      state: { job: { status: 'FAILED', details: { FailureReason: 'Unsupported media.' } } },
    });
    expect(result).toMatchObject({ result: 'stored', status: 'failed' });
    const [row] = await t.db
      .select()
      .from(mediaTranscripts)
      .where(eq(mediaTranscripts.id, check.transcriptId));
    expect(row).toMatchObject({
      status: 'failed',
      error: { code: 'transcribe-failed', message: 'Unsupported media.' },
    });
    expect(
      await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video)),
    ).toMatchObject({ decision: 'skip', reason: 'failed-before' });
    expect(
      await checkFileSet(
        { db: t.db, config, logger: silentLogger },
        { fileSetId: video.fileSetId, batchId: video.batchId, retryFailed: true },
      ),
    ).toMatchObject({
      decision: 'transcribe',
      jobName: expect.stringMatching(/-tv1-2$/) as unknown,
    });
  });

  it('writes nothing for a job a newer one replaced, or for a replaced master', async () => {
    const video = await addVideo(t.db);
    const first = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    if (first.decision !== 'transcribe') throw new Error('skipped');
    // The master is replaced and its own event starts a new job.
    await t.db
      .update(fileSets)
      .set({ sha256: digest(9000 + count) })
      .where(eq(fileSets.id, video.fileSetId));
    const second = await checkFileSet({ db: t.db, config, logger: silentLogger }, started(video));
    expect(second).toMatchObject({
      decision: 'transcribe',
      jobName: expect.stringMatching(/-tv1-2$/) as unknown,
    });
    const collect = collectDeps(t.db);
    expect(await collectTranscript(collect.deps, { action: 'collect', check: first })).toEqual({
      result: 'stale',
      status: 'complete',
      windows: 0,
      changedWindows: 0,
    });
    expect(collect.nudges).toBe(0);
    expect(await transcriptMessages(first.transcriptId)).toEqual([]);
  });
});

describe('the content embedder on transcript-updated', () => {
  it('stores one 1,024-d text vector per window, and none again on a replay', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    const messages = await transcriptMessages(check.transcriptId);
    const e = embedder(t.db);
    const response = await handleEmbedEvents(e.deps, { Records: messages as never });
    expect(response.batchItemFailures).toEqual([]);
    expect(e.texts).toHaveLength(WINDOWS);
    const vectors = await vectorsOf(check.transcriptId);
    expect(vectors).toHaveLength(WINDOWS);
    expect(new Set(vectors.map((v) => v.chunkId)).size).toBe(WINDOWS);
    expect(vectors.every((v) => v.kind === 'transcript' && v.model === 'nova-mme-1024')).toBe(true);
    const [stored] = rowsOfHash(
      await t.db.execute(
        sql`select e.recipe, e.page, e.seq, e.content_hash, c.content_hash as chunk_hash,
          vector_dims(e.embedding::vector) as dims
        from content_embeddings e join content_chunks c on c.id = e.chunk_id
        where c.transcript_id = ${check.transcriptId}::uuid and c.seq = 0`,
      ),
    );
    expect(stored).toMatchObject({ recipe: 'av-60s-v1', page: null, seq: 0, dims: 1024 });

    // The same event again, and the same job collected again: nothing is embedded.
    const replay = embedder(t.db);
    await handleEmbedEvents(replay.deps, { Records: messages as never });
    expect(replay.texts).toEqual([]);
    const again = await collectTranscript(collectDeps(t.db).deps, { action: 'collect', check });
    expect(again).toMatchObject({ result: 'stored', windows: WINDOWS, changedWindows: 0 });
    await handleEmbedEvents(replay.deps, {
      Records: (await transcriptMessages(check.transcriptId)) as never,
    });
    expect(replay.texts).toEqual([]);
    expect((await vectorsOf(check.transcriptId)).map((v) => v.id)).toEqual(
      vectors.map((v) => v.id),
    );
  });

  it('re-embeds only the windows whose text changed', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    await handleEmbedEvents(embedder(t.db).deps, {
      Records: (await transcriptMessages(check.transcriptId)) as never,
    });
    const before = await vectorsOf(check.transcriptId);
    // The same job's output with one word recognised differently, in the first window only.
    const edited = FIXTURE.replace('"content": "More"', '"content": "Many"');
    expect(edited).not.toBe(FIXTURE);
    const result = await collectTranscript(collectDeps(t.db, edited).deps, {
      action: 'collect',
      check,
    });
    expect(result).toMatchObject({ windows: WINDOWS, changedWindows: 1 });
    // Its stale vector went with the change.
    expect(await vectorsOf(check.transcriptId)).toHaveLength(WINDOWS - 1);
    const e = embedder(t.db);
    await handleEmbedEvents(e.deps, {
      Records: (await transcriptMessages(check.transcriptId)) as never,
    });
    expect(e.texts).toHaveLength(1);
    expect(e.texts[0]?.startsWith('Many young men')).toBe(true);
    const after = await vectorsOf(check.transcriptId);
    expect(after.slice(1).map((v) => v.id)).toEqual(before.slice(1).map((v) => v.id));
  });

  it('records a refused window and acknowledges the message', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    const e = embedder(t.db, {
      embed: (text) =>
        text.startsWith('More young men')
          ? Promise.reject(new RefusedInputError('model-refused', 'ValidationException'))
          : Promise.resolve(unit(3)),
    });
    const response = await handleEmbedEvents(e.deps, {
      Records: (await transcriptMessages(check.transcriptId)) as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    const vectors = await vectorsOf(check.transcriptId);
    expect(vectors).toHaveLength(WINDOWS);
    expect(vectors[0]?.error).toEqual({ code: 'model-refused', message: 'ValidationException' });
    expect(vectors.slice(1).every((v) => v.error === null)).toBe(true);
  });

  it('reports a throttled transcript for redelivery, keeping what it stored', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    let calls = 0;
    const e = embedder(t.db, {
      embed: () =>
        (calls += 1) > 2
          ? Promise.reject(new Error('ThrottlingException'))
          : Promise.resolve(unit(calls)),
    });
    const messages = await transcriptMessages(check.transcriptId);
    const response = await handleEmbedEvents(e.deps, { Records: messages as never });
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: messages[0]?.messageId }]);
    expect(await vectorsOf(check.transcriptId)).toHaveLength(2);
  });

  it('stops before the time runs out and continues on its own queue', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    // 25 s left at first, 1 s less per call: six windows start before 20 s (the reserve) is left.
    let left = 25_000;
    const e = embedder(t.db, {
      remainingMs: () => left,
      embed: () => {
        left -= 1_000;
        return Promise.resolve(unit(7));
      },
    });
    const messages = await transcriptMessages(check.transcriptId);
    const response = await handleEmbedEvents(e.deps, { Records: messages as never });
    expect(response.batchItemFailures).toEqual([]);
    expect(e.continued).toEqual([check.transcriptId]);
    const partial = (await vectorsOf(check.transcriptId)).length;
    expect(partial).toBe(6);
    // The continuation message finishes the rest.
    const rest = embedder(t.db);
    await handleEmbedEvents(rest.deps, {
      Records: [{ messageId: 'c1', body: transcriptContinuationBody(check.transcriptId) }] as never,
    });
    expect(rest.texts).toHaveLength(WINDOWS - partial);
    expect(await vectorsOf(check.transcriptId)).toHaveLength(WINDOWS);
  });

  it('leaves image embedding as it was, in the same batch of messages', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    const image = await addImage(t.db);
    const jpegs: string[] = [];
    const e = embedder(t.db);
    const deps: EmbedDeps = {
      ...e.deps,
      images: {
        jpeg: ({ fileSetId }) => {
          jpegs.push(fileSetId);
          return Promise.resolve(new TextEncoder().encode(fileSetId));
        },
      },
      embedder: { model: 'nova-mme-1024', dimension: 1024, embed: () => Promise.resolve(unit(1)) },
    };
    const response = await handleEmbedEvents(deps, {
      Records: [
        fileSetAddedMessage(image.fileSetId, 'i1'),
        ...(await transcriptMessages(check.transcriptId)),
      ] as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    expect(jpegs).toEqual([image.fileSetId]);
    const imageRows = await t.db
      .select({ kind: contentEmbeddings.kind, chunkId: contentEmbeddings.chunkId })
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, image.fileSetId));
    expect(imageRows).toEqual([{ kind: 'image', chunkId: null }]);
    expect(await vectorsOf(check.transcriptId)).toHaveLength(WINDOWS);
  });

  it('acknowledges transcript events without reading them when it has no text model', async () => {
    const video = await addVideo(t.db);
    const { check } = await transcribed(video);
    const { db, images, embedder: images3072, logger } = embedder(t.db).deps;
    const response = await handleEmbedEvents(
      { db, images, embedder: images3072, logger },
      {
        Records: (await transcriptMessages(check.transcriptId)) as never,
      },
    );
    expect(response.batchItemFailures).toEqual([]);
    expect(await vectorsOf(check.transcriptId)).toEqual([]);
  });
});

function rowsOfHash(result: unknown) {
  return (result as { rows: Record<string, unknown>[] }).rows;
}
