import {
  chunkContentHash,
  TRANSCRIPT_CHUNK_RECIPE,
  type TranscriptWindow,
  type TranscriptWord,
} from '@cdl/db';
import { z } from 'zod';

/**
 * The chunker of recipe `av-60s-v1` (S2; design report §2.1): Amazon Transcribe's words become
 * sentences, and sentences are packed greedily into ~60 s windows with one sentence of overlap,
 * each window keeping its words' times so a hit can open at the word.
 *
 * 1. A sentence ends at `.`, `?` or `!`, or where the speaker changes (when labels are on).
 * 2. A window takes sentences until it is at least 45 s long, and closes before a sentence would
 *    take it past 75 s.
 * 3. No window passes 90 s or 1,500 characters: a longer sentence (no punctuation: poor audio,
 *    music, chant) is split at its longest pause over 0.7 s, else every 200 words.
 * 4. Each window starts with the previous window's last sentence, unless the two would pass
 *    the limits of 3.
 * 5. A window runs from its first word's start to its last word's end.
 * 6. Fewer than 5 words in the whole file is no speech: no windows at all.
 */

export const WINDOW_MIN_MS = 45_000;
export const WINDOW_TARGET_MAX_MS = 75_000;
export const WINDOW_MAX_MS = 90_000;
export const WINDOW_MAX_CHARS = 1_500;
/** A long sentence is split at a pause longer than this... */
export const SPLIT_PAUSE_MS = 700;
/** ...or else every this many words. */
export const SPLIT_WORDS = 200;
/** Fewer recognised words than this in a file is `no-speech`. */
export const MIN_SPEECH_WORDS = 5;

/** The part of Transcribe's output JSON (`results.items`) the chunker reads. */
const TranscribeItem = z.object({
  type: z.enum(['pronunciation', 'punctuation']),
  alternatives: z
    .array(z.object({ content: z.string(), confidence: z.coerce.number().optional() }))
    .min(1),
  start_time: z.coerce.number().optional(),
  end_time: z.coerce.number().optional(),
  speaker_label: z.string().optional(),
});

export const TranscribeOutput = z.object({
  results: z.object({ items: z.array(TranscribeItem) }),
});
export type TranscribeOutput = z.infer<typeof TranscribeOutput>;

/** A recognised word with the punctuation that follows it, as the window's text shows it. */
interface Word {
  readonly startMs: number;
  readonly endMs: number;
  readonly content: string;
  readonly confidence: number;
  readonly speaker: string | undefined;
  /** The word and its trailing punctuation: `teeth.` */
  shown: string;
}

type Sentence = readonly Word[];

const SENTENCE_END = /[.?!]$/;

function wordsOf(output: TranscribeOutput): Word[] {
  const words: Word[] = [];
  for (const item of output.results.items) {
    const best = item.alternatives[0];
    if (best === undefined) continue;
    if (item.type === 'punctuation') {
      const last = words.at(-1);
      if (last !== undefined) last.shown += best.content;
      continue;
    }
    if (item.start_time === undefined || item.end_time === undefined) continue;
    const startMs = Math.round(item.start_time * 1000);
    words.push({
      startMs,
      endMs: Math.max(startMs, Math.round(item.end_time * 1000)),
      content: best.content,
      confidence: best.confidence ?? 0,
      speaker: item.speaker_label,
      shown: best.content,
    });
  }
  return words;
}

function sentencesOf(words: readonly Word[]): Sentence[] {
  const sentences: Sentence[] = [];
  let current: Word[] = [];
  for (const word of words) {
    const previous = current.at(-1);
    if (previous !== undefined && word.speaker !== undefined && word.speaker !== previous.speaker) {
      sentences.push(current);
      current = [];
    }
    current.push(word);
    if (SENTENCE_END.test(word.shown)) {
      sentences.push(current);
      current = [];
    }
  }
  if (current.length > 0) sentences.push(current);
  return sentences;
}

const spanMs = (words: readonly Word[]) =>
  words.length === 0 ? 0 : (words.at(-1)?.endMs ?? 0) - (words[0]?.startMs ?? 0);
const textOf = (words: readonly Word[]) => words.map((w) => w.shown).join(' ');
const fits = (words: readonly Word[]) =>
  spanMs(words) <= WINDOW_MAX_MS && textOf(words).length <= WINDOW_MAX_CHARS;

/** A sentence past the hard limits, cut into pieces within them (one word is never cut). */
function splitLong(sentence: Sentence): Sentence[] {
  if (sentence.length <= 1 || fits(sentence)) return [sentence];
  let at = 0;
  let longest = 0;
  // The longest pause between two words.
  for (let i = 1; i < sentence.length; i += 1) {
    const pause = (sentence[i]?.startMs ?? 0) - (sentence[i - 1]?.endMs ?? 0);
    if (pause > longest) {
      longest = pause;
      at = i;
    }
  }
  if (longest > SPLIT_PAUSE_MS) {
    return [...splitLong(sentence.slice(0, at)), ...splitLong(sentence.slice(at))];
  }
  if (sentence.length > SPLIT_WORDS) {
    const pieces: Sentence[] = [];
    for (let i = 0; i < sentence.length; i += SPLIT_WORDS) {
      pieces.push(sentence.slice(i, i + SPLIT_WORDS));
    }
    return pieces.flatMap(splitLong);
  }
  // 200 words still past a limit (very long words): halves until they fit.
  const half = Math.ceil(sentence.length / 2);
  return [...splitLong(sentence.slice(0, half)), ...splitLong(sentence.slice(half))];
}

function windowOf(seq: number, sentences: readonly Sentence[]): TranscriptWindow {
  const words = sentences.flat();
  const text = textOf(words);
  const startMs = words[0]?.startMs ?? 0;
  const endMs = Math.max(words.at(-1)?.endMs ?? 0, startMs + 1);
  return {
    seq,
    startMs,
    endMs,
    text,
    words: words.map((w): TranscriptWord => [w.startMs, w.endMs, w.content, w.confidence]),
    contentHash: chunkContentHash(text, TRANSCRIPT_CHUNK_RECIPE),
  };
}

export interface ChunkedTranscript {
  /** No windows: fewer than `MIN_SPEECH_WORDS` recognised words. */
  readonly noSpeech: boolean;
  readonly windows: readonly TranscriptWindow[];
  readonly wordCount: number;
  /** Mean word confidence (0-1), or null without words. */
  readonly confidence: number | null;
}

/** Transcribe's output as the windows of recipe `av-60s-v1`. */
export function chunkTranscript(output: TranscribeOutput): ChunkedTranscript {
  const words = wordsOf(output);
  const confidence =
    words.length === 0 ? null : words.reduce((sum, w) => sum + w.confidence, 0) / words.length;
  if (words.length < MIN_SPEECH_WORDS) {
    return { noSpeech: true, windows: [], wordCount: words.length, confidence };
  }
  const sentences = sentencesOf(words).flatMap(splitLong);
  const windows: TranscriptWindow[] = [];
  let current: Sentence[] = [];
  /** Sentences of `current` that are not the previous window's overlap. */
  let fresh = 0;
  const flush = () => {
    windows.push(windowOf(windows.length, current));
    const last = current.at(-1);
    current = last === undefined ? [] : [last];
    fresh = 0;
  };
  for (const sentence of sentences) {
    if (fresh > 0) {
      const taken = current.flat();
      const withNext = [...taken, ...sentence];
      if (
        spanMs(taken) >= WINDOW_MIN_MS ||
        spanMs(withNext) > WINDOW_TARGET_MAX_MS ||
        !fits(withNext)
      ) {
        flush();
      }
    }
    // The overlap goes when it and the next sentence would pass the hard limits together.
    if (fresh === 0 && current.length > 0 && !fits([...current.flat(), ...sentence])) {
      current = [];
    }
    current.push(sentence);
    fresh += 1;
  }
  if (fresh > 0) flush();
  return { noSpeech: false, windows, wordCount: words.length, confidence };
}
