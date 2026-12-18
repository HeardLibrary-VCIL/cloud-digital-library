import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  chunkTranscript,
  TranscribeOutput,
  WINDOW_MAX_CHARS,
  WINDOW_MAX_MS,
  WINDOW_MIN_MS,
  WINDOW_TARGET_MAX_MS,
} from '../src/index.js';

/** The `av-60s-v1` chunker (S2, design report §2.1) on a Transcribe output fixture. */

const fixture = TranscribeOutput.parse(
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/transcribe-output.json'), 'utf8')),
);
const recognised = fixture.results.items.filter((i) => i.type === 'pronunciation');

type Item = TranscribeOutput['results']['items'][number];
const w = (content: string, start: number, end: number, speaker?: string): Item => ({
  type: 'pronunciation',
  alternatives: [{ content, confidence: 0.9 }],
  start_time: start,
  end_time: end,
  ...(speaker !== undefined ? { speaker_label: speaker } : {}),
});
const p = (content: string): Item => ({ type: 'punctuation', alternatives: [{ content }] });
const output = (items: Item[]): TranscribeOutput => ({ results: { items } });
const span = (window: { startMs: number; endMs: number }) => window.endMs - window.startMs;

describe('chunkTranscript on the fixture (377 s: narration, then 120 s of song without punctuation)', () => {
  const chunked = chunkTranscript(fixture);
  const { windows } = chunked;

  it('cuts it into ~60 s windows within the hard limits, in order from seq 0', () => {
    expect(chunked.noSpeech).toBe(false);
    expect(chunked.wordCount).toBe(recognised.length);
    expect(windows.map((x) => x.seq)).toEqual(windows.map((_, i) => i));
    expect(windows.length).toBe(8);
    for (const window of windows) {
      expect(span(window)).toBeLessThanOrEqual(WINDOW_MAX_MS);
      expect(window.text.length).toBeLessThanOrEqual(WINDOW_MAX_CHARS);
    }
    // Narration windows (sentences of a few seconds) land between 45 and 75 s.
    for (const window of windows.slice(0, 4)) {
      expect(span(window)).toBeGreaterThanOrEqual(WINDOW_MIN_MS);
      expect(span(window)).toBeLessThanOrEqual(WINDOW_TARGET_MAX_MS);
    }
  });

  it('times each window by its first and last words, and keeps every word with its time', () => {
    for (const window of windows) {
      expect(window.startMs).toBe(window.words[0]?.[0]);
      expect(window.endMs).toBe(window.words.at(-1)?.[1]);
      expect(window.words.map((x) => x[2]).join(' ')).toBe(window.text.replaceAll(/[.,?!]/g, ''));
    }
    expect(windows[0]?.words[0]?.slice(0, 3)).toEqual([500, 780, 'More']);
    expect(windows[0]?.text.startsWith('More young men were turned down for bad teeth')).toBe(true);
  });

  it('starts each window with the previous one’s last sentence, and covers every word', () => {
    const overlaps = windows.slice(1).map((window, i) => {
      const previous = windows[i];
      const lastSentence = previous?.text.match(/[^.?!]+[.?!]$/)?.[0].trim();
      return lastSentence !== undefined && window.text.startsWith(lastSentence);
    });
    // The last window does not: the song's two halves (60 s each) cannot share one with it.
    expect(overlaps).toEqual([true, true, true, true, true, true, false]);
    expect(
      windows[1]?.text.startsWith('Milk, fruit and green vegetables build strong teeth.'),
    ).toBe(true);
    const starts = new Set(windows.flatMap((x) => x.words.map(([start]) => start)));
    expect(starts.size).toBe(recognised.length);
  });

  it('splits the unpunctuated song at its 1.4 s pause, never across it', () => {
    const [first, second] = windows.slice(-2);
    if (!first || !second) throw new Error('missing window');
    expect(first.text).toMatch(/^Few of them were\. oh the shining sea/);
    expect(second.text).toMatch(/^the shining sea .* sing along\.$/);
    expect(second.startMs - first.endMs).toBeGreaterThanOrEqual(1_400);
    // A window closes before a sentence would take it past 75 s: the narration's last window
    // is short rather than run into the song.
    expect(span(windows[5] ?? { startMs: 0, endMs: 0 })).toBeLessThan(WINDOW_MIN_MS);
  });

  it('hashes each window as sha256(recipe | text), and the same input cuts the same windows', () => {
    for (const window of windows) {
      expect(window.contentHash).toBe(
        createHash('sha256').update(`av-60s-v1|${window.text}`).digest('hex'),
      );
    }
    expect(chunkTranscript(fixture)).toEqual(chunked);
  });

  it('reports the mean word confidence', () => {
    const mean =
      recognised.reduce((sum, i) => sum + (i.alternatives[0]?.confidence ?? 0), 0) /
      recognised.length;
    expect(chunked.confidence).toBeCloseTo(mean, 6);
  });
});

describe('chunkTranscript edge cases', () => {
  it('is no speech under five recognised words, punctuation not counted', () => {
    const four = output([
      w('hello', 0, 0.4),
      p('.'),
      w('is', 1, 1.2),
      w('anyone', 1.3, 1.8),
      w('there', 1.9, 2.3),
      p('?'),
    ]);
    expect(chunkTranscript(four)).toMatchObject({ noSpeech: true, windows: [], wordCount: 4 });
    expect(chunkTranscript(output([]))).toMatchObject({ noSpeech: true, confidence: null });
    const five = output([
      w('one', 0, 0.3),
      w('two', 0.4, 0.7),
      w('three', 0.8, 1.1),
      w('four', 1.2, 1.5),
      w('five', 1.6, 1.9),
      p('.'),
    ]);
    const chunked = chunkTranscript(five);
    expect(chunked.noSpeech).toBe(false);
    expect(chunked.windows).toHaveLength(1);
    expect(chunked.windows[0]).toMatchObject({
      startMs: 0,
      endMs: 1900,
      text: 'one two three four five.',
    });
  });

  it('ends a sentence where the speaker changes, when labels are on', () => {
    // Two speakers alternating 50 s turns without punctuation: each turn is its own sentence.
    const items: Item[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      for (let i = 0; i < 100; i += 1) {
        const start = turn * 50 + i * 0.5;
        items.push(w('word', start, start + 0.4, `spk_${String(turn % 2)}`));
      }
    }
    const { windows } = chunkTranscript(output(items));
    // Turn 0 reaches 45 s alone; turn 1 starts the next window with turn 0 as its overlap.
    expect(windows.map((x) => [x.startMs, x.endMs])).toEqual([
      [0, 49_900],
      [50_000, 99_900],
      [100_000, 149_900],
    ]);
  });

  it('splits a sentence without pauses every 200 words', () => {
    // 450 words at 0.25 s with no pause over 0.7 s and no punctuation: 112.5 s.
    const items = Array.from({ length: 450 }, (_, i) => w('la', i * 0.25, i * 0.25 + 0.2));
    const { windows } = chunkTranscript(output(items));
    expect(windows.map((x) => [x.words.length, x.startMs, x.endMs])).toEqual([
      [200, 0, 49_950],
      // The second piece (50 s) and the third (12.5 s) with the second as its overlap.
      [200, 50_000, 99_950],
      [250, 50_000, 112_450],
    ]);
  });

  it('never lets a window pass 1,500 characters', () => {
    const long = 'incomprehensibilities';
    const items = Array.from({ length: 150 }, (_, i) => w(long, i * 0.4, i * 0.4 + 0.3));
    const { windows } = chunkTranscript(output(items));
    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows) expect(window.text.length).toBeLessThanOrEqual(WINDOW_MAX_CHARS);
  });
});
