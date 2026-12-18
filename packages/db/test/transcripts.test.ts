import { auto_explain } from '@electric-sql/pglite/contrib/auto_explain';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contentChunks,
  contentEmbeddings,
  createWork,
  fileSets,
  mediaTranscripts,
  rowsOf,
  updateWork,
  upsertImageEmbedding,
  vectorLiteral,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Transcripts and their windows' vectors (migration 0020): two
 * transcripts of one file coexist beside its image row, a transcript takes its windows and
 * their vectors with it, and the transcript search function returns public windows nearest
 * first through its own 1,024-d HNSW index.
 */

const MODEL = 'nova-mme-1024';
const actor = { username: 'cataloger' };

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase({ extensions: { auto_explain } });
});
afterAll(async () => {
  await t.close();
});

/** A unit 1,024-d vector pointing mostly along `axis`. */
function unit(axis: number, wobble = 0): number[] {
  const v = Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : wobble * Math.sin(i + axis)));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

const digest = (n: number) => n.toString(16).padStart(64, '0');

let count = 0;

/** A video work (public and published unless `isPublic` is false) with one finished file set. */
async function addVideo(options: { isPublic?: boolean; genre?: string } = {}) {
  const n = (count += 1);
  const created = await createWork(
    t.db,
    {
      accessionNumber: `TR-${String(n)}`,
      workType: 'video',
      mods: {
        titleInfo: [{ title: `Film ${String(n)}` }],
        genre: [{ value: options.genre ?? 'educational films' }],
      },
      visibility: options.isPublic === false ? 'private' : 'public',
    },
    actor,
  );
  await updateWork(t.db, created.id, 1, { published: true }, actor);
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({
      workId: created.id,
      role: 'A',
      rank: 1,
      accessionNumber: `TR-${String(n)}-01`,
      mediaKind: 'video',
      status: 'complete',
      sha256: digest(n),
      durationMs: 600_000,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  return { workId: created.id, fileSetId: fileSet.id, sha256: digest(n) };
}

async function addTranscript(
  video: { workId: string; fileSetId: string; sha256: string },
  language: string,
  windows: readonly { text: string; axis: number }[],
) {
  const [transcript] = await t.db
    .insert(mediaTranscripts)
    .values({
      workId: video.workId,
      fileSetId: video.fileSetId,
      language,
      source: 'transcribe',
      status: 'complete',
      mediaSha256: video.sha256,
      recipe: 'transcribe-v1',
      requestedBy: actor.username,
    })
    .returning();
  if (!transcript) throw new Error('no transcript');
  if (windows.length === 0) return { transcript, chunks: [] };
  const chunks = await t.db
    .insert(contentChunks)
    .values(
      windows.map((w, seq) => ({
        workId: video.workId,
        fileSetId: video.fileSetId,
        transcriptId: transcript.id,
        startMs: seq * 60_000,
        endMs: seq * 60_000 + 58_000,
        seq,
        recipe: 'av-60s-v1',
        text: w.text,
        words: [[seq * 60_000, seq * 60_000 + 400, w.text.split(' ')[0] ?? '', 0.98] as const],
        contentHash: digest(1000 + seq),
      })),
    )
    .returning();
  await t.db.insert(contentEmbeddings).values(
    chunks.map((chunk, i) => ({
      workId: video.workId,
      fileSetId: video.fileSetId,
      chunkId: chunk.id,
      seq: chunk.seq,
      kind: 'transcript' as const,
      model: MODEL,
      recipe: 'av-60s-v1',
      contentHash: chunk.contentHash,
      embedding: vectorLiteral(unit(windows[i]?.axis ?? 0, 0.05)),
    })),
  );
  return { transcript, chunks };
}

async function matches(query: number[], filters: object = {}) {
  return rowsOf<{ work_id: string; chunk_id: number; distance: number }>(
    await t.db.execute(sql`
      select work_id, chunk_id, distance
      from nearest_public_transcript_matches_1024(${vectorLiteral(query)}::halfvec(1024), 10,
        ${JSON.stringify(filters)}::jsonb)`),
  );
}

describe('media_transcripts, content_chunks and transcript vectors', () => {
  it('keeps two transcripts of one file beside its image row, each window vector once', async () => {
    const video = await addVideo();
    // The file set's own image (its poster): 0011's key, as the image embedder writes it.
    expect(
      await upsertImageEmbedding(t.db, {
        fileSetId: video.fileSetId,
        sha256: video.sha256,
        model: 'nova-mme-3072',
        outcome: { embedding: Array.from({ length: 3072 }, (_, i) => (i === 0 ? 1 : 0)) },
      }),
    ).toBe(true);
    const en = await addTranscript(video, 'en-US', [
      { text: 'more men are rejected for bad teeth', axis: 1 },
      { text: 'brush your teeth every day', axis: 2 },
    ]);
    // A second language: the same seq 0 and 1, no collision.
    await addTranscript(video, 'es-US', [
      { text: 'dientes', axis: 3 },
      { text: 'cepillo', axis: 4 },
    ]);
    const rows = await t.db
      .select({ kind: contentEmbeddings.kind, seq: contentEmbeddings.seq })
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, video.fileSetId));
    expect(rows.filter((r) => r.kind === 'transcript')).toHaveLength(4);
    expect(rows.filter((r) => r.kind === 'image')).toHaveLength(1);

    // The image row still upserts in place.
    expect(
      await upsertImageEmbedding(t.db, {
        fileSetId: video.fileSetId,
        sha256: video.sha256,
        model: 'nova-mme-3072',
        outcome: { error: { code: 'model-refused', message: 'no' } },
      }),
    ).toBe(true);
    const images = await t.db
      .select({ error: contentEmbeddings.error })
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, video.fileSetId));
    expect(images.filter((r) => r.error !== null)).toHaveLength(1);

    // One vector per chunk and model.
    const chunk = en.chunks[0];
    if (!chunk) throw new Error('no chunk');
    await expect(
      t.db.insert(contentEmbeddings).values({
        workId: video.workId,
        fileSetId: video.fileSetId,
        chunkId: chunk.id,
        kind: 'transcript',
        model: MODEL,
        recipe: 'av-60s-v1',
        contentHash: chunk.contentHash,
        embedding: vectorLiteral(unit(9)),
      }),
    ).rejects.toThrow();
  });

  it('refuses a transcript vector without its chunk, and a window without times', async () => {
    const video = await addVideo();
    await expect(
      t.db.insert(contentEmbeddings).values({
        workId: video.workId,
        fileSetId: video.fileSetId,
        kind: 'transcript',
        model: MODEL,
        recipe: 'av-60s-v1',
        contentHash: digest(7),
        embedding: vectorLiteral(unit(5)),
      }),
    ).rejects.toThrow();
    const { transcript } = await addTranscript(video, 'en-US', []);
    await expect(
      t.db.insert(contentChunks).values({
        workId: video.workId,
        fileSetId: video.fileSetId,
        transcriptId: transcript.id,
        seq: 0,
        recipe: 'av-60s-v1',
        text: 'no times',
        contentHash: digest(8),
      }),
    ).rejects.toThrow();
  });

  it('indexes window text as work documents do', async () => {
    const video = await addVideo();
    await addTranscript(video, 'en-US', [{ text: 'Roger, zero G and I feel fine', axis: 6 }]);
    const found = rowsOf<{ seq: number }>(
      await t.db.execute(sql`
        select seq from content_chunks
        where file_set_id = ${video.fileSetId}::uuid
          and search @@ websearch_to_tsquery('cdl_english', 'feeling fine')`),
    );
    expect(found).toEqual([{ seq: 0 }]);
  });

  it('takes the windows and their vectors with the transcript, and leaves the image row', async () => {
    const video = await addVideo();
    await upsertImageEmbedding(t.db, {
      fileSetId: video.fileSetId,
      sha256: video.sha256,
      model: 'nova-mme-3072',
      outcome: { embedding: Array.from({ length: 3072 }, (_, i) => (i === 1 ? 1 : 0)) },
    });
    const { transcript } = await addTranscript(video, 'en-US', [
      { text: 'one', axis: 10 },
      { text: 'two', axis: 11 },
    ]);
    await t.db.delete(mediaTranscripts).where(eq(mediaTranscripts.id, transcript.id));
    const chunks = await t.db
      .select()
      .from(contentChunks)
      .where(eq(contentChunks.fileSetId, video.fileSetId));
    expect(chunks).toEqual([]);
    const rows = await t.db
      .select({ kind: contentEmbeddings.kind })
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, video.fileSetId));
    expect(rows).toEqual([{ kind: 'image' }]);
  });
});

describe('nearest_public_transcript_matches_1024', () => {
  it('returns public windows nearest first, with their chunks, never private ones', async () => {
    const near = await addVideo();
    const far = await addVideo({ genre: 'newsreels' });
    const hidden = await addVideo({ isPublic: false });
    const a = await addTranscript(near, 'en-US', [{ text: 'jeeps', axis: 20 }]);
    await addTranscript(far, 'en-US', [{ text: 'rockets', axis: 21 }]);
    await addTranscript(hidden, 'en-US', [{ text: 'secret jeeps', axis: 20 }]);
    const query = unit(20);
    const found = await matches(query);
    expect(found[0]).toMatchObject({ work_id: near.workId, chunk_id: a.chunks[0]?.id });
    expect(found.map((m) => m.work_id)).not.toContain(hidden.workId);
    const distances = found.map((m) => m.distance);
    expect([...distances].sort((x, y) => x - y)).toEqual(distances);
    // The search's filters apply, as for images.
    const newsreels = await matches(query, { genre: ['newsreels'] });
    expect(newsreels.map((m) => m.work_id)).toEqual([far.workId]);
  });

  it('reads the transcript HNSW index, never a sequential scan of the vectors', async () => {
    await t.client.exec(`load 'auto_explain';
      set auto_explain.log_min_duration = 0;
      set auto_explain.log_nested_statements = on;
      set auto_explain.log_level = 'notice';`);
    const notices: string[] = [];
    await t.client.query(
      'select * from nearest_public_transcript_matches_1024($1::halfvec(1024), 200, $2::jsonb)',
      [vectorLiteral(unit(20)), '{}'],
      { onNotice: (notice) => notices.push(notice.message ?? '') },
    );
    const plan = notices.filter((p) => p.includes('CTE candidates')).join('\n');
    expect(plan).toContain('Index Scan using content_embeddings_transcript_nova_mme_1024_hnsw');
    expect(plan).not.toContain('Seq Scan on content_embeddings');
    await t.client.exec('set auto_explain.log_min_duration = -1');
  });
});
