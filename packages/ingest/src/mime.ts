import { fileTypeFromBuffer } from 'file-type';

/**
 * Media type sniffing (build plan §4: Meadow's `mime-type` rule, re-implemented on `file-type`
 * rather than copied): the magic bytes at the start of the file decide; only when they are not
 * recognised does the extension, and failing that `application/octet-stream`. The validator
 * uses it for the MIME-per-role rule (`media.ts`) and S5b's mime step records it.
 */

/** Bytes to read from the start of a file: `file-type`'s own sample size. */
export const SNIFF_BYTES = 4100;

export interface SniffedType {
  readonly mime: string;
  /** What decided: the file's content, its extension, or neither. */
  readonly source: 'content' | 'extension' | 'default';
}

const BY_EXTENSION: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  csv: 'text/csv',
  gif: 'image/gif',
  jp2: 'image/jp2',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  json: 'application/json',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
  png: 'image/png',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  txt: 'text/plain',
  vtt: 'text/vtt',
  wav: 'audio/wav',
  webp: 'image/webp',
  xml: 'application/xml',
};

/**
 * TIFF and BigTIFF headers, little- and big-endian. `file-type` reads a TIFF's first directory
 * to tell camera raw formats apart and gives up when the directory lies beyond the sample, which
 * is where libtiff and libvips put it (after the image data): most scanner TIFFs. The header
 * alone identifies a TIFF.
 */
const TIFF_HEADERS: readonly (readonly number[])[] = [
  [0x49, 0x49, 0x2a, 0x00],
  [0x4d, 0x4d, 0x00, 0x2a],
  [0x49, 0x49, 0x2b, 0x00],
  [0x4d, 0x4d, 0x00, 0x2b],
];

function isTiffHeader(head: Uint8Array): boolean {
  return TIFF_HEADERS.some((magic) => magic.every((byte, i) => head[i] === byte));
}

/** The media type of a file from its first `SNIFF_BYTES` bytes and its name. */
export async function sniffMime(head: Uint8Array, filename: string): Promise<SniffedType> {
  const detected = await fileTypeFromBuffer(head);
  if (detected !== undefined) return { mime: detected.mime, source: 'content' };
  if (isTiffHeader(head)) return { mime: 'image/tiff', source: 'content' };
  const extension = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase();
  const byExtension = extension !== undefined ? BY_EXTENSION[extension] : undefined;
  return byExtension !== undefined
    ? { mime: byExtension, source: 'extension' }
    : { mime: 'application/octet-stream', source: 'default' };
}
