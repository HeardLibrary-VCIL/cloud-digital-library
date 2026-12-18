import type { WorkType } from '@cdl/db';

/**
 * Sidecar caption files (S16b, ADR 0033; project lead's call D5): an access row of a video or audio
 * work may name an uploaded WebVTT file in its `captions` column. The validator checks it is
 * one; processing publishes it next to the stream as `media/<pt>/captions/<language>.vtt`.
 */

/** Work types whose access files may carry a caption track. */
export const CAPTIONED_WORK_TYPES: readonly WorkType[] = ['video', 'audio'];

/** The language of a caption track whose row leaves `captions_language` empty. */
export const DEFAULT_CAPTIONS_LANGUAGE = 'en';

/** Caption files above this size are refused (a feature film's captions take about 100 KB). */
export const MAX_CAPTIONS_BYTES = 10 * 1024 * 1024;

/** Bytes the validator reads to recognise a WebVTT file. */
export const WEBVTT_HEAD_BYTES = 16;

/**
 * Whether a file starts like WebVTT: an optional UTF-8 byte order mark, `WEBVTT`, then the end
 * of the line, a space or a tab (the WebVTT file signature).
 */
export function isWebVtt(head: Uint8Array): boolean {
  const text = new TextDecoder('utf-8').decode(head);
  return /^\uFEFF?WEBVTT(?:$|[ \t\r\n])/.test(text);
}
