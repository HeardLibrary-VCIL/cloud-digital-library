import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AccessionConflicts, WorkType } from '@cdl/db';
import type { ValidationFacts } from '../src/rules.js';
import type { StoredObject } from '../src/storage.js';
import type { SniffedType } from '../src/mime.js';

/**
 * Tiny generated files shared by the ingest tests: images of 16 x 12 px (made with sharp), a
 * 5-second 640 x 360 H.264/AAC test pattern, a 3-second mono tone and a 1-second MP3 tone (made
 * with ffmpeg's `testsrc2` and `sine` sources), a caption track, and an MP4 whose header is
 * followed by noise.
 */
export function fixture(
  name:
    | 'tiny.tif'
    | 'tiny.jpg'
    | 'tiny.png'
    | 'tiny.webp'
    | 'tiny.gif'
    | 'tiny.avif'
    | 'tiny.mp4'
    | 'tiny.wav'
    | 'tiny.mp3'
    | 'tiny.vtt'
    | 'corrupt.mp4',
): Uint8Array {
  return new Uint8Array(readFileSync(join(import.meta.dirname, 'fixtures', name)));
}

/**
 * `tiny.tif` with its LZW strip (bytes 8-71, before the directory at 72) overwritten: the header
 * and directory are intact, so it sniffs and validates as a TIFF, but the image cannot be
 * decoded.
 */
export function corruptTiff(): Uint8Array {
  const tiff = fixture('tiny.tif');
  tiff.fill(0xff, 8, 72);
  return tiff;
}

export type SheetRowInput = Readonly<Record<string, string>>;

/** An RFC 4180 sheet with every cell quoted; the header is the union of the rows' keys. */
export function csv(rows: readonly SheetRowInput[], headers?: readonly string[]): string {
  const columns = headers ?? [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  return [columns, ...rows.map((row) => columns.map((column) => row[column] ?? ''))]
    .map((cells) => cells.map(quote).join(','))
    .join('\r\n');
}

/** A one-file work row with the columns every sheet needs. */
export function fileRow(
  work: string,
  file: string,
  extra: SheetRowInput = {},
): Record<string, string> {
  return {
    work_accession_number: work,
    file_accession_number: file,
    filename: `${file}.tif`,
    role: 'A',
    'titleInfo.title': `Title of ${work}`,
    ...extra,
  };
}

export const NO_CONFLICTS: AccessionConflicts = {
  existingWorks: new Set(),
  existingFileSets: new Set(),
  reservedWorks: new Set(),
  reservedFileSets: new Set(),
};

const TIFF: SniffedType = { mime: 'image/tiff', source: 'content' };

/** Facts in which every named path exists as a non-empty TIFF unless overridden. */
export function factsFor(
  paths: readonly string[],
  overrides: {
    readonly types?: Readonly<Record<string, SniffedType>>;
    readonly sizes?: Readonly<Record<string, number>>;
    readonly conflicts?: Partial<AccessionConflicts>;
    readonly ingestibleWorkTypes?: readonly WorkType[];
    /** Whether a caption file starts like WebVTT; `.vtt` paths do unless overridden. */
    readonly webvtt?: Readonly<Record<string, boolean>>;
  } = {},
): ValidationFacts {
  const files = new Map<string, StoredObject>(
    paths.map((path) => [
      path,
      { key: `batches/b/files/${path}`, size: overrides.sizes?.[path] ?? 100, etag: '"e"' },
    ]),
  );
  const types = new Map<string, SniffedType>(
    paths
      .filter((path) => (overrides.sizes?.[path] ?? 100) > 0)
      .map((path) => [path, overrides.types?.[path] ?? TIFF]),
  );
  const webvtt = new Map<string, boolean>(
    paths
      .filter((path) => path.endsWith('.vtt') || overrides.webvtt?.[path] !== undefined)
      .map((path) => [path, overrides.webvtt?.[path] ?? true]),
  );
  return {
    files,
    types,
    webvtt,
    conflicts: { ...NO_CONFLICTS, ...overrides.conflicts },
    ...(overrides.ingestibleWorkTypes !== undefined
      ? { ingestibleWorkTypes: overrides.ingestibleWorkTypes }
      : {}),
  };
}
