import type { ModsRecord } from '@cdl/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contentChunks,
  contentEmbeddings,
  createWork,
  fileSetDerivatives,
  fileSets,
  mediaTranscripts,
  searchWorks,
  transcriptQueryText,
  updateWork,
  upsertImageEmbedding,
  vectorLiteral,
  type SearchHit,
  type SearchRequest,
  type TranscriptWord,
  type Visibility,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Search with transcript results (slice S3, the video demo plan §2.4 and §7.1): what is said in
 * video and audio matches by keyword (`tlex`, the windows' GIN index) and by meaning (`tvec`,
 * the 1,024-d transcript index), each list ranking works by their best window, fused with the
 * record and image lists by reciprocal rank; each hit lists its moments with where to play.
 */

const actor = { username: 'cataloger' };
const AXIS = 11;

/** A unit 1,024-d vector whose cosine similarity with the query (axis AXIS) is `similarity`. */
function toward(similarity: number, other: number): number[] {
  const v = Array.from({ length: 1024 }, () => 0);
  v[AXIS] = similarity;
  v[other] = Math.sqrt(1 - similarity * similarity);
  return v;
}
const QUERY = toward(1, 0);
const FLOOR = 0.3;
const transcriptQuery = { model: 'nova-mme-1024', vector: QUERY, floor: FLOOR } as const;

let t: TestDatabase;
const ids: Record<string, string> = {};
const reels: Record<string, string> = {};
let n = 0;

/** Each word of `text` 400 ms apart from `startMs` (Transcribe's items, punctuation attached). */
const wordsOf = (text: string, startMs: number): TranscriptWord[] =>
  text.split(' ').map((word, i) => [startMs + i * 400, startMs + i * 400 + 300, word, 0.95]);

interface Window {
  readonly text: string;
  readonly startMs: number;
  /** Cosine similarity of the window's vector to the query; no vector when undefined. */
  readonly similarity?: number;
  /** Words to store instead of the text's (to test text and words that do not line up). */
  readonly words?: TranscriptWord[];
}

async function addWork(key: string, mods: ModsRecord, visibility: Visibility = 'public') {
  const created = await createWork(t.db, { accessionNumber: `TS-${key}`, mods, visibility }, actor);
  await updateWork(t.db, created.id, 1, { published: true }, actor);
  ids[key] = created.id;
  return created.id;
}

/** A playable video file set of the work (an HLS stream: one of its canvases) and its windows. */
async function addReel(key: string, workId: string, rank: number, windows: readonly Window[]) {
  n += 1;
  const sha256 = (5000 + n).toString(16).padStart(64, '0');
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({
      workId,
      role: 'A',
      rank,
      accessionNumber: `TS-${key}-${String(rank)}`,
      mediaKind: 'video',
      status: 'complete',
      sha256,
      durationMs: 600_000,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  reels[`${key}/${String(rank)}`] = fileSet.id;
  await t.db.insert(fileSetDerivatives).values({
    fileSetId: fileSet.id,
    kind: 'hls',
    key: `media/${fileSet.id}/index.m3u8`,
    durationMs: 600_000,
    status: 'complete',
  });
  const [transcript] = await t.db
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
    const words = w.words ?? wordsOf(w.text, w.startMs);
    const [chunk] = await t.db
      .insert(contentChunks)
      .values({
        workId,
        fileSetId: fileSet.id,
        transcriptId: transcript.id,
        startMs: w.startMs,
        endMs: (words.at(-1)?.[1] ?? w.startMs) + 1000,
        seq,
        recipe: 'av-60s-v1',
        text: w.text,
        words,
        contentHash: (9000 + n * 100 + seq).toString(16).padStart(64, '0'),
      })
      .returning();
    if (!chunk) throw new Error('no chunk');
    if (w.similarity === undefined) continue;
    n += 1;
    await t.db.insert(contentEmbeddings).values({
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
  t = await createTestDatabase();
  // A speech: "self-government" is said in it, never in its record. Its second window says
  // what the query means without its words.
  const speech = await addWork('speech', {
    titleInfo: [{ title: 'Address at the convention' }],
    genre: [{ value: 'speeches' }],
  });
  await addReel('speech', speech, 1, [
    {
      text: 'Friends, I come before you tonight. The people are fit for self-government, and fit to govern themselves.',
      startMs: 0,
      similarity: 0.5,
    },
    {
      text: 'Ordinary citizens make fewer mistakes ruling themselves than a small elite would.',
      startMs: 58_000,
      similarity: 0.9,
    },
  ]);
  // A two-reel lecture: the phrase is said on its second reel, in four windows.
  const lecture = await addWork('lecture', {
    titleInfo: [{ title: 'Lectures on civics' }],
    genre: [{ value: 'lectures' }],
  });
  await addReel('lecture', lecture, 1, [{ text: 'Welcome to the first lecture.', startMs: 0 }]);
  await addReel(
    'lecture',
    lecture,
    2,
    [0, 1, 2, 3].map((i) => ({
      text: `Part ${String(i)}: on self-government in the colonies.`,
      startMs: 120_000 + i * 60_000,
    })),
  );
  // Its record mentions self-government; nothing is said in it.
  await addWork('record', {
    titleInfo: [{ title: 'Essays on self-government' }],
    genre: [{ value: 'essays' }],
  });
  // Said in a private work's video: never found.
  const secret = await addWork(
    'private',
    { titleInfo: [{ title: 'Private reel' }], genre: [{ value: 'speeches' }] },
    'private',
  );
  await addReel('private', secret, 1, [
    { text: 'Self-government and more self-government.', startMs: 0, similarity: 0.95 },
  ]);
  // Close to the query in meaning, below the floor.
  const far = await addWork('far', { titleInfo: [{ title: 'Cooking show' }] });
  await addReel('far', far, 1, [{ text: 'Whisk the eggs well.', startMs: 0, similarity: 0.2 }]);
  // A wizard film whose soundtrack talks of lions; its record names the wizard.
  const wizard = await addWork('wizard', { titleInfo: [{ title: 'The wizard film' }] });
  await addReel('wizard', wizard, 1, [{ text: 'Lions and tigers and bears.', startMs: 5000 }]);
});

afterAll(async () => {
  await t.close();
});

async function search(request: Partial<SearchRequest> = {}) {
  return searchWorks(t.db, { q: 'self-government', limit: 20, ...request });
}

const keyOf = (hit: SearchHit) =>
  Object.entries(ids).find(([, id]) => id === hit.id)?.[0] ?? hit.id;
const hitOf = (hits: readonly SearchHit[], key: string) => {
  const hit = hits.find((h) => h.id === ids[key]);
  if (hit === undefined) throw new Error(`no hit ${key}`);
  return hit;
};
const marked = (text: string, highlights: readonly { start: number; end: number }[]) =>
  highlights.map((h) => text.slice(h.start, h.end));

describe('search with transcript results', () => {
  it('finds a phrase said only in a video, with the moment where its words are said', async () => {
    const result = await search({ q: '"fit to govern"' });
    expect(result.contentSearch).toBe('off');
    expect(result.hits.map(keyOf)).toEqual(['speech']);
    const [hit] = result.hits;
    expect(hit?.match).toMatchObject({ keyword: null, transcript: 1, momentCount: 1 });
    const [moment] = hit?.match?.moments ?? [];
    // The first word of the span of 8 s saying the most of the query's words: "fit" is the
    // window's 10th word, 400 ms apart, followed by "government", "fit" and "govern" (from the
    // second "fit", 1.6 s later, only "fit" and "govern" follow).
    expect(moment).toMatchObject({
      fileSetId: reels['speech/1'],
      page: 1,
      startMs: 9 * 400,
      via: ['keyword'],
    });
    expect(moment?.endMs).toBeGreaterThan(moment?.startMs ?? 0);
    // Every word of the query is marked ("government" is "govern" in English).
    expect(marked(moment?.text ?? '', moment?.highlights ?? [])).toEqual([
      'fit',
      'government',
      'fit',
      'govern',
    ]);
  });

  it('opens a keyword match at the first matched word, on the right reel', async () => {
    const result = await search();
    expect(result.contentSearch).toBe('off');
    expect(new Set(result.hits.map(keyOf))).toEqual(new Set(['speech', 'lecture', 'record']));
    const speech = hitOf(result.hits, 'speech');
    // "self-government," is the 12th word.
    expect(speech.match?.moments[0]).toMatchObject({ startMs: 11 * 400, via: ['keyword'] });
    // The lecture's four windows match: three listed, best first, all on its second reel.
    const lecture = hitOf(result.hits, 'lecture').match;
    expect(lecture?.momentCount).toBe(4);
    expect(lecture?.moments).toHaveLength(3);
    for (const moment of lecture?.moments ?? []) {
      expect(moment).toMatchObject({ fileSetId: reels['lecture/2'], page: 2, via: ['keyword'] });
      // "self-government" is its 4th word.
      expect((moment.startMs - 120_000) % 60_000).toBe(3 * 400);
    }
    // The record match is a keyword match of the record only.
    expect(hitOf(result.hits, 'record').match).toMatchObject({
      keyword: 1,
      transcript: null,
      moments: [],
      momentCount: 0,
    });
    // Fused by reciprocal rank: the record first among records, the two videos 1 and 2 by what
    // is said in them.
    expect(result.hits.map((hit) => hit.score)).toEqual([
      expect.closeTo(1 / 61, 6),
      expect.closeTo(1 / 61, 6),
      expect.closeTo(1 / 62, 6),
    ]);
  });

  it('finds a paraphrase by meaning, opening a second before its window', async () => {
    const result = await search({ q: 'what the many think', transcript: transcriptQuery });
    expect(result.contentSearch).toBe('on');
    expect(result.hits.map(keyOf)).toEqual(['speech']);
    const match = result.hits[0]?.match;
    expect(match).toMatchObject({ keyword: null, image: null, transcript: 1, momentCount: 2 });
    // Nearest first; neither window says a word of the query; a window at 0 opens at 0.
    expect(match?.moments.map((m) => [m.startMs, m.via])).toEqual([
      [57_000, ['meaning']],
      [0, ['meaning']],
    ]);
    expect(match?.moments[0]?.text).toMatch(/^Ordinary citizens make fewer mistakes/);
  });

  it('opens a match by meaning at a word of the query it says', async () => {
    const result = await search({ q: 'the rule of the many', transcript: transcriptQuery });
    const match = result.hits[0]?.match;
    // "ruling" (rule) is the 6th word of the window at 58 s; no word is a keyword match there,
    // as "many" is not said.
    expect(match?.moments.map((m) => [m.startMs, m.via])).toEqual([
      [58_000 + 5 * 400, ['meaning']],
      [0, ['meaning']],
    ]);
    expect(marked(match?.moments[0]?.text ?? '', match?.moments[0]?.highlights ?? [])).toEqual([
      'ruling',
    ]);
  });

  it('marks a window matched both ways and opens it at the word', async () => {
    const result = await search({ transcript: transcriptQuery });
    const speech = hitOf(result.hits, 'speech');
    expect(speech.match?.moments.map((m) => [m.startMs, m.via])).toEqual([
      [11 * 400, ['keyword', 'meaning']],
      [57_000, ['meaning']],
    ]);
    // A keyword hit ranks by keyword (what is said ranks it first, 1/61); that its meaning ranks
    // it first too only breaks ties (ADR 0052).
    expect(speech.band).toBe('keyword');
    expect(speech.score).toBeCloseTo(1 / 61, 6);
    expect(result.hits.map(keyOf)[0]).toBe('speech');
  });

  it('never returns private works, nor windows below the floor', async () => {
    for (const request of [{}, { transcript: transcriptQuery }]) {
      const result = await search(request);
      expect(result.hits.map(keyOf)).not.toContain('private');
      expect(result.total).toBe(result.hits.length);
    }
    // By meaning, the cooking show's window (0.2) is below the floor; by keyword it matches.
    const meaning = await search({ q: 'kitchen', transcript: transcriptQuery });
    expect(meaning.hits.map(keyOf)).toEqual(['speech']);
    const keyword = await search({ q: 'whisk' });
    expect(keyword.hits.map(keyOf)).toEqual(['far']);
    expect(keyword.hits[0]?.match?.moments.map((m) => m.via)).toEqual([['keyword']]);
  });

  it('applies the filters to both transcript lists, and counts facets over them', async () => {
    for (const request of [{}, { transcript: transcriptQuery }]) {
      const result = await search({ ...request, filters: { genre: ['lectures'] } });
      expect(result.hits.map(keyOf)).toEqual(['lecture']);
      expect(result.facets.genre).toEqual([{ value: 'lectures', label: 'lectures', count: 1 }]);
    }
    const all = await search();
    expect(all.facets.genre.map((f) => f.value).sort()).toEqual(['essays', 'lectures', 'speeches']);
  });

  it('leaves out transcript matches whose record or window has an excluded word', async () => {
    expect((await search({ q: 'lions' })).hits.map(keyOf)).toEqual(['wizard']);
    expect((await search({ q: 'lions -wizard' })).hits).toEqual([]);
    const meaning = await search({ q: 'self-government -citizens', transcript: transcriptQuery });
    expect(hitOf(meaning.hits, 'speech').match?.moments.map((m) => m.startMs)).toEqual([11 * 400]);
  });

  it('keeps keyword search as it was when nothing said matches', async () => {
    const result = await search({ q: 'essays' });
    expect(result.contentSearch).toBe('off');
    expect(result.hits.map(keyOf)).toEqual(['record']);
    expect(result.hits[0]?.match).toBeNull();
    // ts_rank, not a fused score.
    expect(result.hits[0]?.score).not.toBeCloseTo(1 / 61, 3);
    const browse = await searchWorks(t.db, { limit: 20 });
    expect(browse.hits.every((hit) => hit.match === null && hit.score === null)).toBe(true);
  });

  it('pages through the fused order with keyset cursors', async () => {
    for (const request of [{}, { transcript: transcriptQuery }, { sort: 'title' as const }]) {
      const all = (await search({ ...request, limit: 20 })).hits.map(keyOf);
      const seen: string[] = [];
      let after: SearchRequest['after'];
      for (let i = 0; i < 10; i += 1) {
        const page = await search({ ...request, limit: 1, after });
        seen.push(...page.hits.map(keyOf));
        if (page.next === null) break;
        after = page.next;
      }
      expect(seen).toEqual(all);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it('opens at the window start when the words do not line up with the text', async () => {
    const work = await addWork('misaligned', { titleInfo: [{ title: 'Interview' }] });
    await addReel('misaligned', work, 1, [
      {
        text: 'Well — um, the zeppelin landed.',
        startMs: 30_000,
        // "—" is no word of Transcribe's, so the text has one token more than the words.
        words: [
          [30_000, 30_200, 'Well', 0.9],
          [30_300, 30_500, 'um,', 0.9],
          [30_600, 30_700, 'the', 0.9],
          [30_800, 31_500, 'zeppelin', 0.9],
          [31_600, 32_000, 'landed.', 0.9],
        ],
      },
      { text: 'A blimp is not a zeppelin.', startMs: 90_000, words: [] },
    ]);
    const result = await search({ q: 'zeppelin' });
    expect(result.hits[0]?.match?.moments.map((m) => m.startMs).sort((a, b) => a - b)).toEqual([
      30_800, 90_000,
    ]);
  });
});

describe('search with images and transcripts', () => {
  it('fuses image matches with transcript matches, leaving image-only works as they were', async () => {
    const before = await searchWorks(t.db, {
      q: 'statue',
      limit: 20,
      image: { model: 'nova-mme-1024', vector: toward(1, 0), floor: 0.3 },
    });
    expect(before.hits).toEqual([]);
    const work = await addWork('statue', { titleInfo: [{ title: 'Garden' }] });
    const [fileSet] = await t.db
      .insert(fileSets)
      .values({
        workId: work,
        role: 'A',
        rank: 1,
        accessionNumber: 'TS-statue-1',
        mediaKind: 'image',
        status: 'complete',
        sha256: 'f'.repeat(64),
        pyramidKey: 'pyramids/statue.tif',
        width: 100,
        height: 100,
      })
      .returning();
    if (!fileSet) throw new Error('no file set');
    await upsertImageEmbedding(t.db, {
      fileSetId: fileSet.id,
      sha256: 'f'.repeat(64),
      model: 'nova-mme-1024',
      outcome: { embedding: toward(0.8, 50) },
    });
    const result = await search({
      q: 'self-government',
      image: { model: 'nova-mme-1024', vector: QUERY, floor: 0.3 },
      transcript: transcriptQuery,
    });
    const statue = hitOf(result.hits, 'statue');
    expect(statue.match).toMatchObject({
      keyword: null,
      image: 1,
      transcript: null,
      moments: [],
      momentCount: 0,
    });
    expect(statue.score).toBeCloseTo(1 / 61, 6);
    expect(hitOf(result.hits, 'speech').match).toMatchObject({ image: null, transcript: 1 });
  });

  it('refuses a transcript vector of the wrong size', async () => {
    await expect(
      search({ transcript: { model: 'nova-mme-1024', vector: [1, 0], floor: 0.3 } }),
    ).rejects.toThrow(/nova-mme-1024 query needs 1024 dimensions/);
  });
});

describe('transcript words as Amazon Transcribe writes them', () => {
  it('reads hyphens, thousands separators and number words as Transcribe writes them', () => {
    expect(transcriptQueryText('single-point release harness')).toBe(
      'single point release harness',
    );
    expect(transcriptQueryText('2,200 pounds')).toBe('2200 pounds');
    expect(transcriptQueryText('zero G and I feel fine')).toBe('0 G and I feel fine');
    expect(transcriptQueryText('Ten men, one every two minutes')).toBe('10 men, 1 every 2 minutes');
    // Unchanged: exclusions, numbers without separators, words containing number words.
    for (const q of ['lions -wizard', '17500 miles', 'often someone tension', '"self-"']) {
      expect(transcriptQueryText(q)).toBe(q);
    }
  });

  it('finds what is said however the query writes it, and opens where the phrase is', async () => {
    const filler =
      'Doctors in every town tell the same story to anyone who will listen, year after year, about the health of the young people they see.';
    const first = `Teeth and the harness matter. ${filler} More men are rejected for bad teeth than for any other reason. ${filler} The single point release harness holds two chutes.`;
    const second = 'The jeep weighed no more than 2200 pounds. Roger, 0 G and I feel fine.';
    const work = await addWork('transcribed', { titleInfo: [{ title: 'Newsreel' }] });
    await addReel('transcribed', work, 1, [
      { text: first, startMs: 0 },
      { text: second, startMs: 60_000 },
    ]);
    /** When `word` is said in `text` at `startMs` (wordsOf: 400 ms a word). */
    const said = (text: string, word: string, startMs: number) =>
      startMs + text.split(' ').indexOf(word) * 400;
    const at = async (q: string) => {
      const result = await search({ q });
      const [moment] = hitOf(result.hits, 'transcribed').match?.moments ?? [];
      return { startMs: moment?.startMs, via: moment?.via };
    };
    // "teeth" and "harness" are said first, alone, more than 8 s before the phrases.
    expect(await at('rejected for bad teeth')).toEqual({
      startMs: said(first, 'rejected', 0),
      via: ['keyword'],
    });
    // The hyphenated query finds the words said apart.
    expect(await at('single-point release harness')).toEqual({
      startMs: said(first, 'single', 0),
      via: ['keyword'],
    });
    expect(await at('2,200 pounds')).toEqual({
      startMs: said(second, '2200', 60_000),
      via: ['keyword'],
    });
    const zero = (await search({ q: 'zero G and I feel fine' })).hits[0]?.match?.moments[0];
    expect(zero?.startMs).toBe(said(second, '0', 60_000));
    expect(marked(zero?.text ?? '', zero?.highlights ?? [])).toEqual(['0', 'G', 'feel', 'fine']);
  });
});
