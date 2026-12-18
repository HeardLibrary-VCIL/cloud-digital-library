/**
 * The image file directories (IFDs) of a TIFF (TIFF 6.0 §2; BigTIFF), read through ranged reads
 * so a multi-gigabyte master is never downloaded to count its pages (S16h, ADR 0037). Each
 * directory is an image; a directory flagged as a reduced-resolution copy (a pyramid level, a
 * thumbnail) or a transparency mask belongs to the page before it. The directory's index is what
 * libvips (sharp's `page`) opens.
 */

/** Reads `length` bytes from `offset` (fewer at the end of the file). */
export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

export interface TiffDirectory {
  /** Position in the IFD chain, from 0: sharp's `page`. */
  readonly index: number;
  readonly width: number;
  readonly height: number;
  /** A reduced-resolution copy or a mask (NewSubfileType bit 0 or 2, or SubfileType 2 or 3). */
  readonly auxiliary: boolean;
}

/** The TIFF cannot be walked: not a TIFF, or a directory points outside the file. */
export class TiffStructureError extends Error {
  override readonly name = 'TiffStructureError';
}

/** Directories read at most: far above any book, and a guard against corrupt chains. */
export const MAX_TIFF_DIRECTORIES = 10_000;
/** Bytes per ranged read: one read covers a directory and usually its neighbours. */
const BLOCK = 16 * 1024;

const NEW_SUBFILE_TYPE = 254;
const SUBFILE_TYPE = 255;
const IMAGE_WIDTH = 256;
const IMAGE_LENGTH = 257;
/** NewSubfileType: reduced-resolution version (bit 0), transparency mask (bit 2). */
const REDUCED_OR_MASK = 0b101;

/** TIFF field types and their sizes in bytes. */
const TYPE_SIZES: Readonly<Record<number, number>> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
  16: 8,
  17: 8,
  18: 8,
};

/** Ranged reads in aligned blocks, cached, so neighbouring directories cost one request. */
function blockReader(read: ReadRange): (offset: number, length: number) => Promise<Uint8Array> {
  const blocks = new Map<number, Promise<Uint8Array>>();
  const block = (index: number) => {
    let found = blocks.get(index);
    if (found === undefined) {
      found = read(index * BLOCK, BLOCK);
      blocks.set(index, found);
    }
    return found;
  };
  return async (offset, length) => {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const at = offset + filled;
      const data = await block(Math.floor(at / BLOCK));
      const from = at % BLOCK;
      const piece = data.subarray(from, Math.min(data.length, from + length - filled));
      if (piece.length === 0) break;
      out.set(piece, filled);
      filled += piece.length;
    }
    return out.subarray(0, filled);
  };
}

/** Every directory of the TIFF `read` reads, in chain order. */
export async function readTiffDirectories(read: ReadRange): Promise<TiffDirectory[]> {
  const bytes = blockReader(read);
  const header = await bytes(0, 16);
  const order = String.fromCharCode(header[0] ?? 0, header[1] ?? 0);
  if (order !== 'II' && order !== 'MM') throw new TiffStructureError('The file is not a TIFF');
  const little = order === 'II';
  const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = view(header).getUint16(2, little);
  if (magic !== 42 && magic !== 43) throw new TiffStructureError('The file is not a TIFF');
  const big = magic === 43;
  // Offsets past 2^53 cannot be file positions; Number() keeps them exact below that.
  const offsetAt = (data: DataView, at: number) =>
    big ? Number(data.getBigUint64(at, little)) : data.getUint32(at, little);
  const countSize = big ? 8 : 2;
  const entrySize = big ? 20 : 12;
  const valueAt = big ? 12 : 8;

  const directories: TiffDirectory[] = [];
  const seen = new Set<number>();
  let next = offsetAt(view(header), big ? 8 : 4);
  while (next !== 0) {
    if (seen.has(next) || directories.length >= MAX_TIFF_DIRECTORIES) {
      throw new TiffStructureError('The TIFF directory chain loops or is too long');
    }
    seen.add(next);
    const countBytes = await bytes(next, countSize);
    if (countBytes.length < countSize) {
      throw new TiffStructureError(`A TIFF directory lies outside the file (at ${next})`);
    }
    const count = big
      ? Number(view(countBytes).getBigUint64(0, little))
      : view(countBytes).getUint16(0, little);
    const length = count * entrySize + (big ? 8 : 4);
    const entries = await bytes(next + countSize, length);
    if (entries.length < length) {
      throw new TiffStructureError(`A TIFF directory is cut short (at ${next})`);
    }
    const data = view(entries);
    const tags = new Map<number, number>();
    for (let i = 0; i < count; i += 1) {
      const at = i * entrySize;
      const tag = data.getUint16(at, little);
      if (![NEW_SUBFILE_TYPE, SUBFILE_TYPE, IMAGE_WIDTH, IMAGE_LENGTH].includes(tag)) continue;
      const type = data.getUint16(at + 2, little);
      // These tags hold one SHORT or LONG (or LONG8), stored in the entry itself.
      const size = TYPE_SIZES[type] ?? 0;
      const value =
        size === 2
          ? data.getUint16(at + valueAt, little)
          : size === 4
            ? data.getUint32(at + valueAt, little)
            : size === 8 && big
              ? Number(data.getBigUint64(at + valueAt, little))
              : undefined;
      if (value !== undefined) tags.set(tag, value);
    }
    const subfile = tags.get(NEW_SUBFILE_TYPE) ?? 0;
    const oldSubfile = tags.get(SUBFILE_TYPE);
    directories.push({
      index: directories.length,
      width: tags.get(IMAGE_WIDTH) ?? 0,
      height: tags.get(IMAGE_LENGTH) ?? 0,
      auxiliary: (subfile & REDUCED_OR_MASK) !== 0 || oldSubfile === 2 || oldSubfile === 3,
    });
    next = offsetAt(data, count * entrySize);
  }
  return directories;
}

/** The pages of a TIFF: its directories that are images in their own right. */
export function tiffPages(directories: readonly TiffDirectory[]): TiffDirectory[] {
  return directories.filter((directory) => !directory.auxiliary);
}
