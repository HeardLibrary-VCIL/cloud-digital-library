import exifr from 'exifr';
import type { ExifResult } from './events.js';
import type { ObjectRef, ObjectStore } from './objects.js';

/**
 * The exif step (build plan §4): the TIFF/EXIF tags Meadow keeps, read with `exifr` (pure
 * JavaScript, no exiftool binary) by ranged reads, so a multi-GB TIFF whose directory sits at
 * its end costs a few small GETs instead of a download.
 *
 * The tag list is Meadow's (`lambdas/exif/exif.js`, a list of TIFF 6.0 tags: facts, not copied
 * code), keyed by tag number so the names below are exiftool's whatever exifr calls them.
 * Values are kept raw (numbers, strings, number arrays), not translated.
 */

/** TIFF tag number → name, as Meadow (exiftool) names them. */
export const EXIF_TAGS: ReadonlyMap<number, string> = new Map([
  [0x00fe, 'NewSubfileType'],
  [0x00ff, 'SubfileType'],
  [0x0100, 'ImageWidth'],
  [0x0101, 'ImageHeight'],
  [0x0102, 'BitsPerSample'],
  [0x0103, 'Compression'],
  [0x0106, 'PhotometricInterpretation'],
  [0x0107, 'Thresholding'],
  [0x0108, 'CellWidth'],
  [0x0109, 'CellLength'],
  [0x010a, 'FillOrder'],
  [0x010e, 'ImageDescription'],
  [0x010f, 'Make'],
  [0x0110, 'Model'],
  [0x0112, 'Orientation'],
  [0x0115, 'SamplesPerPixel'],
  [0x0118, 'MinSampleValue'],
  [0x0119, 'MaxSampleValue'],
  [0x011a, 'XResolution'],
  [0x011b, 'YResolution'],
  [0x011c, 'PlanarConfiguration'],
  [0x0120, 'FreeOffsets'],
  [0x0121, 'FreeByteCounts'],
  [0x0122, 'GrayResponseUnit'],
  [0x0123, 'GrayResponseCurve'],
  [0x0128, 'ResolutionUnit'],
  [0x0131, 'Software'],
  [0x0132, 'DateTime'],
  [0x013b, 'Artist'],
  [0x013c, 'HostComputer'],
  [0x0140, 'ColorMap'],
  [0x0152, 'ExtraSamples'],
  [0x8298, 'Copyright'],
]);

/** Arrays longer than this (e.g. a 16-bit ColorMap) are left out rather than stored. */
const MAX_ARRAY_LENGTH = 1024;
const CHUNK = 64 * 1024;

type ChunkedReaderClass = new (
  input: string,
  options: unknown,
) => {
  input: string;
  size?: number;
  set(chunk: Uint8Array, offset: number, extend: boolean): unknown;
};

interface RangeSource {
  readonly read: (offset: number, length: number) => Promise<Uint8Array>;
}

/** Inputs of the ranged reader, by the pseudo-URL handed to exifr. */
const sources = new Map<string, RangeSource>();

/**
 * exifr reads strings containing `://` with its URL reader, a chunked reader that fetches byte
 * ranges. This subclass reads the ranges through the step's object store instead, with the
 * ETag check that applies to every read of an upload.
 */
function installRangeReader(): void {
  const UrlReader = exifr.fileReaders.get('url') as unknown as ChunkedReaderClass;
  if ((UrlReader as { cdlRangeReader?: true }).cdlRangeReader) return;
  class RangeReader extends UrlReader {
    static cdlRangeReader = true as const;
    async _readChunk(offset: number, length: number): Promise<unknown> {
      const source = sources.get(this.input);
      if (source === undefined) throw new Error(`No range source for ${this.input}`);
      const chunk = await source.read(offset, length);
      if (chunk.byteLength !== length) this.size = offset + chunk.byteLength;
      if (chunk.byteLength === 0) return undefined;
      return this.set(chunk, offset, true);
    }
  }
  exifr.fileReaders.set('url', RangeReader);
}

/**
 * A string tag without its NULs, trimmed, or undefined when nothing is left. exifr strips only
 * trailing NULs before trimming, so padding after the terminator ('NIKON', NUL, spaces) leaves a
 * NUL inside the value, and Postgres jsonb rejects \u0000.
 */
function text(value: string): string | undefined {
  const cleaned = value.replaceAll('\0', '').trim();
  return cleaned === '' ? undefined : cleaned;
}

function plain(value: unknown): unknown {
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return Array.from(value as unknown as ArrayLike<number>);
  }
  if (typeof value === 'string') return text(value);
  return value;
}

/** The picked tags of a parsed IFD0, named, JSON-safe and storable in jsonb (no NULs). */
export function pickTags(parsed: Record<string | number, unknown> | undefined) {
  const tags: Record<string, unknown> = {};
  for (const [code, name] of EXIF_TAGS) {
    const value = plain(parsed?.[code]);
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length > MAX_ARRAY_LENGTH) continue;
    if (value instanceof Uint8Array) continue;
    tags[name] = value;
  }
  return tags;
}

let reads = 0;

/**
 * The file's tags, `{}` when it has none, or `null` with a warning when its metadata cannot be
 * parsed: EXIF is descriptive, so a damaged directory does not fail the file (a damaged image
 * fails the pyramid step).
 */
export async function readExif(
  store: ObjectStore,
  upload: ObjectRef,
  warn: (message: string, error: unknown) => void = () => undefined,
): Promise<ExifResult> {
  installRangeReader();
  reads += 1;
  const input = `cdl-range://${reads}/${upload.key}`;
  sources.set(input, { read: (offset, length) => store.readRange(upload, offset, length) });
  try {
    // exifr's typings omit the chunked-reading options it documents and honours.
    const options = {
      tiff: true,
      ifd0: [...EXIF_TAGS.keys()] as never,
      ifd1: false,
      exif: false,
      gps: false,
      interop: false,
      makerNote: false,
      userComment: false,
      xmp: false,
      icc: false,
      iptc: false,
      jfif: false,
      ihdr: false,
      translateKeys: false,
      translateValues: false,
      reviveValues: false,
      sanitize: true,
      mergeOutput: true,
      chunked: true,
      firstChunkSize: CHUNK,
      chunkSize: CHUNK,
      chunkLimit: 20,
      silentErrors: false,
    };
    const parsed = (await exifr.parse(input, options)) as Record<number, unknown> | undefined;
    return { exif: pickTags(parsed) };
  } catch (error) {
    if (error instanceof Error && error.name === 'PermanentError') throw error;
    warn('Unreadable EXIF; recorded as none', error);
    return { exif: null };
  } finally {
    sources.delete(input);
  }
}
