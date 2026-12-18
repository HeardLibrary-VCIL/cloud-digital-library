import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

/**
 * JPEG 2000 (JP2, JPX and raw codestreams) decoded by OpenJPEG (BSD-2-Clause) compiled to
 * WebAssembly, through the decode-only build of `@cornerstonejs/codec-openjpeg` (MIT; S16h,
 * ADR 0037): the prebuilt libvips in sharp has no OpenJPEG, so the pyramid step decodes the
 * master to raw pixels here and sharp writes the pyramid from them. No native binary joins the
 * bundle.
 *
 * OpenJPEG decodes the whole image at once into a heap that cannot exceed 2 GiB and only grows.
 * So the header is read first (`readJpeg2000Header`) and the image is decoded at the smallest
 * resolution level that fits the heap budget and still reaches the pyramid's largest edge
 * (`chooseReduction`); every decode runs in a fresh WASM instance, which is dropped afterwards.
 *
 * The package's Emscripten loader is CommonJS that reads `__dirname`, which an ESM bundle does
 * not have, so it is required at run time from `node_modules/` (the pyramid function installs it
 * beside its bundle) rather than bundled.
 */

/** OpenJPEG's heap may hold this much (its build caps the heap at 2 GiB, and growth overshoots). */
export const JPEG2000_HEAP_BUDGET = 1.25 * 2 ** 30;
/** What OpenJPEG holds per decoded sample besides the output: one 32-bit integer. */
const WORK_BYTES_PER_SAMPLE = 4;
/** The decoder's own allocations besides the image. */
const HEAP_OVERHEAD = 64 * 2 ** 20;
/** Bytes read into the heap per `readSync` call (it reads at most 2 GiB at a time). */
const READ_CHUNK = 64 * 2 ** 20;

/** The file cannot be decoded: corrupt, or a kind of JPEG 2000 the pyramid step does not take. */
export class Jpeg2000Error extends Error {
  override readonly name = 'Jpeg2000Error';
}

/** Even the smallest resolution level of the image does not fit the decoder's heap. */
export class Jpeg2000TooLargeError extends Error {
  override readonly name = 'Jpeg2000TooLargeError';
}

/** The JP2 signature box (JP2 and JPX files). */
const JP2_SIGNATURE = [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
/** SOC then SIZ: the start of a raw codestream (`.j2c`, `.j2k`). */
const CODESTREAM_START = [0xff, 0x4f, 0xff, 0x51];

const startsWith = (head: Uint8Array, magic: readonly number[]) =>
  head.length >= magic.length && magic.every((byte, i) => head[i] === byte);

/** Whether `head` (the first bytes of a file) starts a JPEG 2000 file or codestream. */
export function isJpeg2000(head: Uint8Array): boolean {
  return startsWith(head, JP2_SIGNATURE) || startsWith(head, CODESTREAM_START);
}

/** Colour spaces of the JP2 `colr` box's enumerated method that this module tells apart. */
export type Jpeg2000ColourSpace = 'srgb' | 'gray' | 'sycc' | 'cmyk' | 'other';

/** What the main header of the (first) codestream and the JP2 header boxes say. */
export interface Jpeg2000Header {
  /** The image area of the reference grid (`Xsiz - XOsiz`). */
  readonly width: number;
  readonly height: number;
  /** The grid's offsets, which the size of a reduced level depends on. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly components: number;
  /** Bits per sample of the first component. */
  readonly bitDepth: number;
  /** Some component is sampled more coarsely than the grid (chroma subsampling). */
  readonly subsampled: boolean;
  /** Resolution levels below full resolution that can be decoded (the fewest of any component). */
  readonly levels: number;
  /** The `colr` box's enumerated colour space; null without one (a raw codestream, an ICC profile). */
  readonly colourSpace: Jpeg2000ColourSpace | null;
}

type Read = (offset: number, length: number) => Uint8Array;

const u16 = (b: Uint8Array, at: number) => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u32 = (b: Uint8Array, at: number) => u16(b, at) * 0x10000 + u16(b, at + 2);
const typeOf = (b: Uint8Array, at: number) =>
  String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0);

interface Box {
  readonly type: string;
  /** Where the box's content starts and ends. */
  readonly start: number;
  readonly end: number;
}

/** The boxes in [`from`, `to`): JP2 box headers (ISO/IEC 15444-1 Annex I.4). */
function boxes(read: Read, from: number, to: number): Box[] {
  const found: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const head = read(at, 16);
    let length = u32(head, 0);
    let header = 8;
    if (length === 1) {
      length = u32(head, 8) * 0x1_0000_0000 + u32(head, 12);
      header = 16;
    } else if (length === 0) {
      length = to - at;
    }
    if (length < header || at + length > to) {
      throw new Jpeg2000Error(`The JPEG 2000 file has a malformed ${typeOf(head, 4)} box`);
    }
    found.push({ type: typeOf(head, 4), start: at + header, end: at + length });
    at += length;
  }
  return found;
}

const ENUMERATED_COLOUR_SPACES: Readonly<Record<number, Jpeg2000ColourSpace>> = {
  12: 'cmyk',
  16: 'srgb',
  17: 'gray',
  18: 'sycc',
};

/** The colour space of a `colr` box's content, if it uses the enumerated method. */
function colourOf(colr: Uint8Array): Jpeg2000ColourSpace | null {
  if (colr[0] !== 1) return null;
  return ENUMERATED_COLOUR_SPACES[u32(colr, 3)] ?? 'other';
}

/** Main-header markers (ISO/IEC 15444-1 Annex A). */
const SIZ = 0xff51;
const COD = 0xff52;
const COC = 0xff53;
const SOT = 0xff90;

/** The image facts of the codestream at `offset`, from its SIZ, COD and COC segments. */
function readCodestream(
  read: Read,
  offset: number,
  end: number,
): Omit<Jpeg2000Header, 'colourSpace'> {
  const start = read(offset, 4);
  if (u16(start, 0) !== 0xff4f || u16(start, 2) !== SIZ) {
    throw new Jpeg2000Error('The JPEG 2000 codestream does not start with SOC and SIZ');
  }
  let at = offset + 2;
  let size: Omit<Jpeg2000Header, 'colourSpace' | 'levels'> | undefined;
  let levels = Number.POSITIVE_INFINITY;
  while (at + 4 <= end) {
    const marker = read(at, 4);
    const code = u16(marker, 0);
    if (code === SOT) break;
    const length = u16(marker, 2);
    if ((code & 0xff00) !== 0xff00 || length < 2) {
      throw new Jpeg2000Error('The JPEG 2000 main header is malformed');
    }
    const segment = code === SIZ || code === COD || code === COC ? read(at + 4, length - 2) : null;
    if (segment !== null && code === SIZ) {
      const components = u16(segment, 34);
      if (components < 1 || segment.length < 36 + 3 * components) {
        throw new Jpeg2000Error('The JPEG 2000 SIZ segment is malformed');
      }
      const sizes = Array.from({ length: components }, (_, c) => segment.subarray(36 + 3 * c));
      const [first] = sizes;
      size = {
        width: u32(segment, 2) - u32(segment, 10),
        height: u32(segment, 6) - u32(segment, 14),
        offsetX: u32(segment, 10),
        offsetY: u32(segment, 14),
        components,
        bitDepth: ((first?.[0] ?? 0) & 0x7f) + 1,
        subsampled: sizes.some((c) => c[1] !== 1 || c[2] !== 1),
      };
    } else if (segment !== null && code === COD) {
      levels = Math.min(levels, segment[5] ?? 0);
    } else if (segment !== null && code === COC) {
      // Ccoc is one byte for fewer than 257 components; then Scoc, then the levels.
      const wide = (size?.components ?? 0) >= 257;
      levels = Math.min(levels, segment[wide ? 3 : 2] ?? 0);
    }
    at += 2 + length;
  }
  if (size === undefined || !(size.width > 0 && size.height > 0)) {
    throw new Jpeg2000Error('The JPEG 2000 codestream has no image size');
  }
  return { ...size, levels: Number.isFinite(levels) ? levels : 0 };
}

/**
 * The header of the JPEG 2000 file `read` reads (`size` bytes): a JP2/JPX file's first
 * codestream and its colour specification, or a raw codestream.
 */
export function readJpeg2000Header(read: Read, size: number): Jpeg2000Header {
  const head = read(0, JP2_SIGNATURE.length);
  if (startsWith(head, CODESTREAM_START)) {
    return { ...readCodestream(read, 0, size), colourSpace: null };
  }
  if (!startsWith(head, JP2_SIGNATURE)) throw new Jpeg2000Error('The file is not JPEG 2000');
  const top = boxes(read, 0, size);
  const codestream = top.find((box) => box.type === 'jp2c');
  if (codestream === undefined) throw new Jpeg2000Error('The JPEG 2000 file has no codestream');
  const header = top.find((box) => box.type === 'jp2h');
  const colr =
    header !== undefined
      ? boxes(read, header.start, header.end).find((box) => box.type === 'colr')
      : undefined;
  const colourSpace =
    colr !== undefined ? colourOf(read(colr.start, Math.min(colr.end - colr.start, 7))) : null;
  return {
    ...readCodestream(read, codestream.start, Math.min(codestream.end, size)),
    colourSpace,
  };
}

/** The pixel size of the image `reduction` resolution levels below full (B.5 of the standard). */
export function reducedSize(
  header: Jpeg2000Header,
  reduction: number,
): { width: number; height: number } {
  const scale = 2 ** reduction;
  const edge = (offset: number, extent: number) =>
    Math.ceil((offset + extent) / scale) - Math.ceil(offset / scale);
  return {
    width: edge(header.offsetX, header.width),
    height: edge(header.offsetY, header.height),
  };
}

/** What decoding at `reduction` holds in the heap: the file, the work buffers and the output. */
export function decodeHeapBytes(
  header: Jpeg2000Header,
  fileBytes: number,
  reduction: number,
): number {
  const { width, height } = reducedSize(header, reduction);
  const output = header.bitDepth > 8 ? 2 : 1;
  return (
    fileBytes +
    width * height * header.components * (WORK_BYTES_PER_SAMPLE + output) +
    HEAP_OVERHEAD
  );
}

/**
 * The resolution level to decode at: never more pixels than a pyramid of at most `maxEdge`
 * needs (the level just above `maxEdge`, which sharp then reduces), and fewer when the heap
 * budget requires; undefined when no level fits.
 */
export function chooseReduction(
  header: Jpeg2000Header,
  fileBytes: number,
  options: { readonly heapBudget: number; readonly maxEdge: number },
): number | undefined {
  const longEdge = (reduction: number) => {
    const { width, height } = reducedSize(header, reduction);
    return Math.max(width, height);
  };
  let reduction = 0;
  while (reduction < header.levels && longEdge(reduction + 1) >= options.maxEdge) reduction += 1;
  for (; reduction <= header.levels; reduction += 1) {
    if (decodeHeapBytes(header, fileBytes, reduction) <= options.heapBudget) return reduction;
  }
  return undefined;
}

/** A decoded image: 8 bits per sample, interleaved, rows without padding. */
export interface DecodedJpeg2000 {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** Gray or RGB. */
  readonly channels: 1 | 3;
  /** Resolution levels below full resolution it was decoded at. */
  readonly reduction: number;
  readonly header: Jpeg2000Header;
}

/** The parts of the decode-only build's Embind API used here (the package ships no types). */
interface J2KDecoder {
  /** A view of `length` bytes of the WASM heap for the encoded image. */
  getEncodedBuffer(length: number): Uint8Array;
  /** A view of the decoded samples (interleaved, 1 or 2 bytes each), valid until `delete`. */
  getDecodedBuffer(): Uint8Array;
  /** Decodes `level` levels below full resolution, every quality layer at layer 0. */
  decodeSubResolution(level: number, layer: number): void;
  /** The image after decoding (zeros when it failed). */
  getFrameInfo(): {
    readonly width: number;
    readonly bitsPerSample: number;
    readonly componentCount: number;
    readonly isSigned: boolean;
  };
  delete(): void;
}

type OpenJpegFactory = (options: {
  readonly print: (text: string) => void;
  readonly printErr: (text: string) => void;
  readonly instantiateWasm: (
    imports: object,
    done: (instance: object, module: WebAssembly.Module) => void,
  ) => object;
}) => Promise<{ readonly J2KDecoder: new () => J2KDecoder }>;

const require = createRequire(import.meta.url);

/**
 * The WebAssembly API of the runtime; the repository's TypeScript libraries (ES2024, no DOM)
 * declare its types but not the global.
 */
const wasm = (
  globalThis as unknown as {
    readonly WebAssembly: {
      compile(bytes: Uint8Array): Promise<WebAssembly.Module>;
      instantiate(module: WebAssembly.Module, imports: object): Promise<object>;
    };
  }
).WebAssembly;

let compiled: Promise<WebAssembly.Module> | undefined;

/** A fresh OpenJPEG instance, from the module compiled once per process. */
async function instantiate() {
  const factory = require('@cornerstonejs/codec-openjpeg/decodewasmjs') as OpenJpegFactory;
  compiled ??= readFile(require.resolve('@cornerstonejs/codec-openjpeg/decodewasm')).then((bytes) =>
    wasm.compile(bytes),
  );
  const module = await compiled;
  return factory({
    // OpenJPEG reports progress on stdout; a failed decode shows as an empty result instead.
    print: () => undefined,
    printErr: () => undefined,
    instantiateWasm: (imports, done) => {
      void wasm.instantiate(module, imports).then((instance) => {
        done(instance, module);
      });
      return {};
    },
  });
}

/** Reads `size` bytes of `fd` into `view` (a view of the heap: no copy in the JavaScript heap). */
function readInto(fd: number, view: Uint8Array, size: number): void {
  let read = 0;
  while (read < size) {
    const got = readSync(fd, view, read, Math.min(READ_CHUNK, size - read), read);
    if (got === 0) throw new Jpeg2000Error(`The file ended after ${read} of ${size} bytes`);
    read += got;
  }
}

/** Interleaved samples of `bits` (signed or not, 1 or 2 bytes each) as 8-bit samples. */
function toEightBit(decoded: Uint8Array, bits: number, signed: boolean): Uint8Array {
  if (bits === 8 && !signed) return decoded.slice();
  const wide = bits > 8;
  const samples = wide ? decoded.length / 2 : decoded.length;
  const out = new Uint8Array(samples);
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  const offset = signed ? 2 ** (bits - 1) : 0;
  const shift = Math.max(bits - 8, 0);
  const max = 2 ** bits - 1;
  for (let i = 0; i < samples; i += 1) {
    // The heap is little-endian; signed samples are stored as two's complement.
    let value = wide
      ? signed
        ? view.getInt16(i * 2, true)
        : view.getUint16(i * 2, true)
      : signed
        ? view.getInt8(i)
        : view.getUint8(i);
    value = Math.min(Math.max(value + offset, 0), max);
    out[i] = shift > 0 ? value >> shift : value << (8 - bits);
  }
  return out;
}

/**
 * Decodes the JPEG 2000 file at `path` to 8-bit pixels, at the resolution `chooseReduction`
 * picks. Throws `Jpeg2000Error` for files it cannot decode and `Jpeg2000TooLargeError` when no
 * resolution level fits the heap budget.
 */
export async function decodeJpeg2000(
  path: string,
  options: { readonly heapBudget?: number; readonly maxEdge: number },
): Promise<DecodedJpeg2000> {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const read: Read = (offset, length) => {
      const buffer = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      if (buffer.length > 0) readSync(fd, buffer, 0, buffer.length, offset);
      return buffer;
    };
    const header = readJpeg2000Header(read, size);
    if (header.subsampled) {
      throw new Jpeg2000Error('JPEG 2000 with subsampled components is not supported');
    }
    if (header.bitDepth > 16) {
      throw new Jpeg2000Error(`JPEG 2000 with ${header.bitDepth}-bit samples is not supported`);
    }
    if (header.colourSpace === 'cmyk') {
      throw new Jpeg2000Error('CMYK JPEG 2000 is not supported');
    }
    // The decoder writes gray or RGB only (an alpha channel or a fourth component fails it).
    if (header.components !== 1 && header.components !== 3) {
      throw new Jpeg2000Error(
        `JPEG 2000 with ${header.components} components is not supported (gray or RGB only)`,
      );
    }
    const heapBudget = options.heapBudget ?? JPEG2000_HEAP_BUDGET;
    const reduction = chooseReduction(header, size, { heapBudget, maxEdge: options.maxEdge });
    if (reduction === undefined) {
      throw new Jpeg2000TooLargeError(
        `The JPEG 2000 image is ${header.width} x ${header.height} px in ${size} bytes; even ` +
          `its smallest resolution level needs more than the decoder's ` +
          `${Math.round(heapBudget / 2 ** 20)} MiB`,
      );
    }
    const { width, height } = reducedSize(header, reduction);
    const openjpeg = await instantiate();
    const decoder: J2KDecoder = new openjpeg.J2KDecoder();
    try {
      readInto(fd, decoder.getEncodedBuffer(size), size);
      try {
        decoder.decodeSubResolution(reduction, 0);
      } catch (error) {
        // A C++ exception arrives as a bare pointer.
        throw new Jpeg2000Error(
          `OpenJPEG cannot decode the file: ${error instanceof Error ? error.message : 'internal error'}`,
        );
      }
      const frame = decoder.getFrameInfo();
      // Read the heap after decoding: it may have grown (and moved) meanwhile.
      const decoded = decoder.getDecodedBuffer();
      const channels = frame.componentCount;
      const bytes = frame.bitsPerSample > 8 ? 2 : 1;
      if (
        frame.width === 0 ||
        !(channels === 1 || channels === 3) ||
        decoded.length !== width * height * channels * bytes
      ) {
        throw new Jpeg2000Error('OpenJPEG cannot decode the file (corrupt or unsupported)');
      }
      // OpenJPEG itself converts sYCC to sRGB.
      const data = toEightBit(decoded, frame.bitsPerSample, frame.isSigned);
      return { data, width, height, channels, reduction, header };
    } finally {
      decoder.delete();
    }
  } finally {
    closeSync(fd);
  }
}
