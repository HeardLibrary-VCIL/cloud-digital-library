import {
  contentChunks,
  contentEmbeddings,
  fileSetDerivatives,
  fileSets,
  mediaTranscripts,
  vectorLiteral,
  type Database,
} from '@cdl/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryVectors, SearchVectors, UnavailableReason } from '../src/query-vectors.js';
import { addWork, createTestApi, expectResponse, type TestApi } from './support.js';

/**
 * GET /search with transcript results (slice S3): what is said in a video matches by keyword
 * with or without query vectors, and by meaning with the transcript vector; each hit says
 * where to play (`match.moments`), and cursors keep their ranking.
 */

interface Moment {
  fileSetId: string;
  page: number | null;
  startMs: number;
  endMs: number;
  text: string;
  highlights: { start: number; end: number }[];
  via: ('keyword' | 'meaning')[];
}

interface Results {
  items: {
    accessionNumber: string;
    match: { keyword: number | null; transcript: number | null; moments: Moment[] } | null;
  }[];
  nextCursor: string | null;
  contentSearch: 'on' | 'off' | 'unavailable';
}

const AXIS = 5;
function toward(similarity: number, other: number): number[] {
  const v = Array.from({ length: 1024 }, () => 0);
  v[AXIS] = similarity;
  v[other] = Math.sqrt(1 - similarity * similarity);
  return v;
}

/** Fake vectors: the image vector, and the transcript vector unless it is `down`. */
class FakeVectors implements QueryVectors {
  transcriptDown: UnavailableReason | undefined;
  readonly asked: { q: string; patient: boolean }[] = [];
  vectorsFor(q: string, options: { readonly patient?: boolean } = {}): Promise<SearchVectors> {
    this.asked.push({ q, patient: options.patient === true });
    return Promise.resolve({
      image: { status: 'on', model: 'nova-mme-1024', vector: toward(1, 0), cached: false },
      transcript:
        this.transcriptDown !== undefined
          ? { status: 'unavailable', reason: this.transcriptDown }
          : { status: 'on', model: 'nova-mme-1024', vector: toward(1, 0), cached: false },
    });
  }
}

let api: TestApi;
const vectors = new FakeVectors();
const reels: Record<string, string> = {};
let n = 0;

/** A video with one transcript window per text, 60 s apart, and its vector's similarities. */
async function addVideo(
  db: Database,
  key: string,
  windows: { text: string; similarity: number }[],
) {
  const workId = await addWork(db, key, { titleInfo: [{ title: `Film ${String(n + 1)}` }] });
  n += 1;
  const sha256 = (700 + n).toString(16).padStart(64, '0');
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId,
      role: 'A',
      rank: 1,
      accessionNumber: `${key}-1`,
      mediaKind: 'video',
      status: 'complete',
      sha256,
      durationMs: 600_000,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  reels[key] = fileSet.id;
  await db.insert(fileSetDerivatives).values({
    fileSetId: fileSet.id,
    kind: 'hls',
    key: `media/${fileSet.id}/index.m3u8`,
    durationMs: 600_000,
    status: 'complete',
  });
  const [transcript] = await db
    .insert(mediaTranscripts)
    .values({
      workId,
      fileSetId: fileSet.id,
      language: 'en-US',
      source: 'transcribe',
      status: 'complete',
      mediaSha256: sha256,
      recipe: 'transcribe-v1',
    })
    .returning();
  if (!transcript) throw new Error('no transcript');
  for (const [seq, w] of windows.entries()) {
    const startMs = 10_000 + seq * 60_000;
    const [chunk] = await db
      .insert(contentChunks)
      .values({
        workId,
        fileSetId: fileSet.id,
        transcriptId: transcript.id,
        startMs,
        endMs: startMs + 55_000,
        seq,
        recipe: 'av-60s-v1',
        text: w.text,
        words: w.text
          .split(' ')
          .map((word, i) => [startMs + i * 500, startMs + i * 500 + 400, word, 1] as const),
        contentHash: (800 + n * 10 + seq).toString(16).padStart(64, '0'),
      })
      .returning();
    if (!chunk) throw new Error('no chunk');
    n += 1;
    await db.insert(contentEmbeddings).values({
      workId,
      fileSetId: fileSet.id,
      chunkId: chunk.id,
      seq,
      kind: 'transcript',
      model: 'nova-mme-1024',
      recipe: 'av-60s-v1',
      contentHash: chunk.contentHash,
      embedding: vectorLiteral(toward(w.similarity, 100 + n)),
    });
  }
}

beforeAll(async () => {
  api = await createTestApi(vectors);
  await addVideo(api.db, 'VID-1', [
    { text: 'We watched the zeppelin drift over the field.', similarity: 0.2 },
  ]);
  await addVideo(api.db, 'VID-2', [
    { text: 'The pilots talk about their training.', similarity: 0.1 },
    { text: 'An airship floats above the town.', similarity: 0.8 },
  ]);
  await addWork(api.db, 'BOOK', { titleInfo: [{ title: 'A history of the zeppelin' }] });
});

afterAll(async () => {
  await api.close();
});

const accessions = (body: Results) => body.items.map((item) => item.accessionNumber);

describe('GET /search with transcript matches', () => {
  it('matches what is said by keyword and by meaning, with where to play', async () => {
    const response = await api.get('/search?q=zeppelin');
    const body = await expectResponse<Results>(response, '/search', 200);
    expect(body.contentSearch).toBe('on');
    expect(new Set(accessions(body))).toEqual(new Set(['VID-1', 'VID-2', 'BOOK']));
    const said = body.items.find((item) => item.accessionNumber === 'VID-1');
    expect(said?.match).toMatchObject({ keyword: null, transcript: 1 });
    // "zeppelin" is the fourth word, 500 ms apart.
    expect(said?.match?.moments).toEqual([
      {
        fileSetId: reels['VID-1'],
        page: 1,
        startMs: 11_500,
        endMs: 65_000,
        text: 'We watched the zeppelin drift over the field.',
        highlights: [{ start: 15, end: 23 }],
        via: ['keyword'],
      },
    ]);
    // An airship, by meaning: a second before its window.
    const meant = body.items.find((item) => item.accessionNumber === 'VID-2');
    expect(meant?.match?.moments.map((m) => [m.startMs, m.via])).toEqual([[69_000, ['meaning']]]);
  });

  it('pages with cursors that keep the fused ranking', async () => {
    const all = accessions(
      await expectResponse<Results>(await api.get('/search?q=zeppelin'), '/search', 200),
    );
    const seen: string[] = [];
    let path = '/search?q=zeppelin&limit=1';
    for (let page = 0; page < 5; page += 1) {
      const body = await expectResponse<Results>(await api.get(path), '/search', 200);
      seen.push(...accessions(body));
      if (body.nextCursor === null) break;
      path = `/search?q=zeppelin&limit=1&cursor=${body.nextCursor}`;
    }
    expect(seen).toEqual(all);
    expect(vectors.asked.at(-1)).toEqual({ q: 'zeppelin', patient: true });
  });

  it('falls back to keyword matches of records and transcripts without the vector', async () => {
    vectors.transcriptDown = 'timeout';
    try {
      const response = await api.get('/search?q=zeppelin');
      const body = await expectResponse<Results>(response, '/search', 200);
      expect(body.contentSearch).toBe('unavailable');
      expect(new Set(accessions(body))).toEqual(new Set(['VID-1', 'BOOK']));
      expect(response.headers.get('cache-control')).toBe('public, max-age=10');
      const said = body.items.find((item) => item.accessionNumber === 'VID-1');
      expect(said?.match?.moments.map((m) => m.via)).toEqual([['keyword']]);
    } finally {
      vectors.transcriptDown = undefined;
    }
  });

  it("answers 503 for a cursor's page whose transcript vector is unavailable", async () => {
    const first = await expectResponse<Results>(
      await api.get('/search?q=zeppelin&limit=1'),
      '/search',
      200,
    );
    vectors.transcriptDown = 'rate-limited';
    try {
      const response = await api.get(
        `/search?q=zeppelin&limit=1&cursor=${String(first.nextCursor)}`,
      );
      await expectResponse(response, '/search', 503);
    } finally {
      vectors.transcriptDown = undefined;
    }
  });
});
