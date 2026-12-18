import sharp from 'sharp';
import type { ObjectStore } from '../objects.js';

/**
 * The poster of a video (S16b, ADR 0033): one of MediaConvert's frame captures, the one nearest
 * a tenth of the running time that is not (nearly) black, since films often open on black. It
 * becomes the file set's own image, so thumbnails and cards work as for images.
 */

/** Where in the running time the poster is taken from. */
export const POSTER_POSITION = 0.1;
/** Frames whose mean brightness (0-255) is below this count as black. */
export const DARK_MEAN = 24;
/** Frames looked at before settling for the nearest one. */
const MAX_TRIES = 5;
/** Frame captures are JPEGs of at most 1080p: far below this. */
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export interface Frame {
  readonly key: string;
  readonly atMs: number;
}

/** The frames in the order they are tried: nearest the poster position first. */
export function posterCandidates(frames: readonly Frame[], durationMs: number): Frame[] {
  const target = durationMs * POSTER_POSITION;
  return [...frames].sort(
    (a, b) => Math.abs(a.atMs - target) - Math.abs(b.atMs - target) || a.atMs - b.atMs,
  );
}

/** Mean brightness of an image, 0-255 (the mean of its colour channels). */
export async function meanBrightness(image: Uint8Array): Promise<number> {
  const { channels } = await sharp(image).stats();
  const colour = channels.slice(0, 3);
  return colour.reduce((sum, channel) => sum + channel.mean, 0) / colour.length;
}

/** Key of the poster frame in `bucket`; throws when the video has no frame captures. */
export async function choosePoster(
  store: ObjectStore,
  bucket: string,
  frames: readonly Frame[],
  durationMs: number,
): Promise<string> {
  const candidates = posterCandidates(frames, durationMs);
  const nearest = candidates[0];
  if (nearest === undefined) throw new Error('The video has no frame captures to make a poster of');
  for (const frame of candidates.slice(0, MAX_TRIES)) {
    const image = await store.readStart({ bucket, key: frame.key }, MAX_FRAME_BYTES);
    if ((await meanBrightness(image)) >= DARK_MEAN) return frame.key;
  }
  return nearest.key;
}
