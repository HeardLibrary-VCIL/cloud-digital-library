import { PDFiumModule } from '@hyzyla/pdfium';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

/**
 * PDFium (BSD-3-Clause / Apache-2.0) compiled to WebAssembly, through the raw module of
 * `@hyzyla/pdfium` (MIT; S16d, ADR 0034): no native binary joins the bundle. The wrapper's own
 * classes hide what the pages step needs (page labels, sizes without loading a page, reading
 * the file straight into the WASM heap), so this module calls the PDFium C API itself.
 *
 * PDFium's heap only grows: every `openPdf` instantiates a fresh WASM instance from the module
 * compiled once per process, and `close` drops it, so one large page never weighs on the next
 * invocation in the same Lambda environment.
 */

/** The PDFium C functions used here (`fpdfview.h`, `fpdf_text.h`, `fpdf_doc.h`). */
interface Pdfium {
  _FPDF_InitLibraryWithConfig(config: object): void;
  _FPDF_DestroyLibrary(): void;
  _FPDF_LoadMemDocument(data: number, size: number, password: number): number;
  _FPDF_CloseDocument(document: number): void;
  _FPDF_GetLastError(): number;
  _FPDF_GetPageCount(document: number): number;
  _FPDF_GetPageSizeByIndexF(document: number, index: number, size: number): number;
  _FPDF_GetPageLabel(document: number, index: number, buffer: number, length: number): number;
  _FPDF_LoadPage(document: number, index: number): number;
  _FPDF_ClosePage(page: number): void;
  _FPDFText_LoadPage(page: number): number;
  _FPDFText_ClosePage(text: number): void;
  _FPDFText_CountChars(text: number): number;
  _FPDFText_GetUnicode(text: number, index: number): number;
  _FPDFText_IsGenerated(text: number, index: number): number;
  _FPDFText_HasUnicodeMapError(text: number, index: number): number;
  _FPDFText_GetCharBox(
    text: number,
    index: number,
    left: number,
    right: number,
    bottom: number,
    top: number,
  ): number;
  _FPDF_PageToDevice(
    page: number,
    startX: number,
    startY: number,
    sizeX: number,
    sizeY: number,
    rotate: number,
    pageX: number,
    pageY: number,
    deviceX: number,
    deviceY: number,
  ): number;
  _FPDFBitmap_CreateEx(
    width: number,
    height: number,
    format: number,
    buffer: number,
    stride: number,
  ): number;
  _FPDFBitmap_FillRect(
    bitmap: number,
    left: number,
    top: number,
    width: number,
    height: number,
    color: number,
  ): void;
  _FPDFBitmap_GetBuffer(bitmap: number): number;
  _FPDFBitmap_GetStride(bitmap: number): number;
  _FPDFBitmap_Destroy(bitmap: number): void;
  _FPDF_RenderPageBitmap(
    bitmap: number,
    page: number,
    x: number,
    y: number,
    width: number,
    height: number,
    rotate: number,
    flags: number,
  ): void;
  wasmExports: { malloc(size: number): number; free(pointer: number): void };
  HEAPU8: Uint8Array;
}

/** `FPDF_GetLastError` codes. */
const FPDF_ERR_PASSWORD = 4;
const FPDF_ERR_SECURITY = 5;
/** `FPDFBitmap_BGRA`, rendered as RGBA with `FPDF_REVERSE_BYTE_ORDER`. */
const FPDF_BITMAP_BGRA = 4;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
/** Bytes read into the heap per `readSync` call (it reads at most 2 GiB at a time). */
const READ_CHUNK = 64 * 1024 * 1024;

export type PdfErrorCode = 'pdf-encrypted' | 'pdf-unreadable';

/** A PDF PDFium cannot open: password-protected, or not a (readable) PDF. */
export class PdfError extends Error {
  override readonly name = 'PdfError';
  constructor(
    readonly code: PdfErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** A page as the split step records it: size in points (rotation applied), label, text. */
export interface PdfPageInfo {
  readonly widthPt: number;
  readonly heightPt: number;
  /** The PDF's own label of the page (`iv`, `A-1`), when it has one. */
  readonly label: string | null;
  /** Characters of the page's text layer (0 for a scan without OCR). */
  readonly textChars: number;
}

/** A rendered page: RGBA, 8 bits per sample, rows without padding. */
export interface RenderedPage {
  readonly width: number;
  readonly height: number;
  /** A view of the WASM heap, valid until `release` or `close`. */
  readonly data: Uint8Array;
  release(): void;
}

/**
 * A character of a page's text layer (S16e): its code point and, unless PDFium generated it (the
 * spaces and line breaks it infers between text runs), its box in the pixels of a render.
 */
export interface PdfChar {
  readonly char: string;
  readonly generated: boolean;
  /** The font maps the glyph to no Unicode character (a broken or symbolic encoding). */
  readonly unmapped: boolean;
  /** `[left, top, right, bottom]` in render pixels; null for generated characters. */
  readonly box: readonly [number, number, number, number] | null;
}

export interface PdfDocument {
  readonly pageCount: number;
  /** Page `index` (0-based) without rendering it. */
  pageInfo(index: number): PdfPageInfo;
  /** Renders page `index` at `width` × `height` pixels on white. */
  render(index: number, width: number, height: number): RenderedPage;
  /**
   * The characters of page `index`'s text layer in PDFium's reading order, their boxes in the
   * pixels of a `width` × `height` render (the page's rotation applied, as `render` does).
   */
  chars(index: number, width: number, height: number): PdfChar[];
  /** Frees the document and the WASM instance. */
  close(): void;
}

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

/** Where `pdfium.wasm` is: beside the Lambda bundle (`CDL_PDFIUM_WASM`), else in node_modules. */
function wasmLocation(): string | URL {
  const configured = process.env['CDL_PDFIUM_WASM'];
  if (configured !== undefined && configured !== '') return configured;
  return new URL(import.meta.resolve('@hyzyla/pdfium/pdfium.wasm'));
}

async function instantiate(): Promise<Pdfium> {
  compiled ??= readFile(wasmLocation()).then((bytes) => wasm.compile(bytes));
  const module = await compiled;
  const pdfium = (await PDFiumModule({
    instantiateWasm: (imports, done) => {
      void wasm.instantiate(module, imports as object).then((instance) => {
        done(instance as Parameters<typeof done>[0], module);
      });
      return {};
    },
  })) as unknown as Pdfium;
  pdfium._FPDF_InitLibraryWithConfig({
    version: 2,
    m_pUserFontPaths: null,
    m_pIsolate: null,
    m_v8EmbedderSlot: 0,
    m_pPlatform: null,
  });
  return pdfium;
}

/** Reads `path` into a fresh heap allocation (no copy of the file in the JavaScript heap). */
function readInto(pdfium: Pdfium, path: string): { pointer: number; size: number } {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size === 0) throw new PdfError('pdf-unreadable', 'The PDF is empty');
    const pointer = pdfium.wasmExports.malloc(size);
    if (pointer === 0) throw new Error(`PDFium could not allocate ${size} bytes`);
    let read = 0;
    while (read < size) {
      const length = Math.min(READ_CHUNK, size - read);
      const got = readSync(fd, pdfium.HEAPU8, pointer + read, length, read);
      if (got === 0) throw new Error(`${path} ended after ${read} of ${size} bytes`);
      read += got;
    }
    return { pointer, size };
  } finally {
    closeSync(fd);
  }
}

function utf16(pdfium: Pdfium, pointer: number, bytes: number): string {
  // The length includes the terminating NUL (two bytes).
  return new TextDecoder('utf-16le').decode(pdfium.HEAPU8.slice(pointer, pointer + bytes - 2));
}

/** Opens the PDF at `path` (a local file) in a new PDFium instance. */
export async function openPdf(path: string): Promise<PdfDocument> {
  const pdfium = await instantiate();
  let file: { pointer: number; size: number } | undefined;
  let document = 0;
  const free = () => {
    if (document !== 0) pdfium._FPDF_CloseDocument(document);
    if (file !== undefined) pdfium.wasmExports.free(file.pointer);
    pdfium._FPDF_DestroyLibrary();
    document = 0;
    file = undefined;
  };
  try {
    file = readInto(pdfium, path);
    document = pdfium._FPDF_LoadMemDocument(file.pointer, file.size, 0);
    if (document === 0) {
      const error = pdfium._FPDF_GetLastError();
      if (error === FPDF_ERR_PASSWORD || error === FPDF_ERR_SECURITY) {
        throw new PdfError(
          'pdf-encrypted',
          'The PDF is password-protected or uses an unsupported security handler',
        );
      }
      throw new PdfError('pdf-unreadable', `PDFium cannot open the file (error ${error})`);
    }
  } catch (error) {
    free();
    throw error;
  }
  const opened = document;
  const pageCount = pdfium._FPDF_GetPageCount(opened);
  const withPage = <T>(index: number, use: (page: number) => T): T => {
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) {
      throw new RangeError(`No page ${index} in a PDF of ${pageCount} pages`);
    }
    const page = pdfium._FPDF_LoadPage(opened, index);
    if (page === 0) throw new PdfError('pdf-unreadable', `Page ${index + 1} cannot be loaded`);
    try {
      return use(page);
    } finally {
      pdfium._FPDF_ClosePage(page);
    }
  };
  return {
    pageCount,
    pageInfo(index) {
      return withPage(index, (page) => {
        const size = pdfium.wasmExports.malloc(8);
        let widthPt = 0;
        let heightPt = 0;
        try {
          if (pdfium._FPDF_GetPageSizeByIndexF(opened, index, size) !== 0) {
            const floats = new Float32Array(pdfium.HEAPU8.buffer, size, 2);
            widthPt = floats[0] ?? 0;
            heightPt = floats[1] ?? 0;
          }
        } finally {
          pdfium.wasmExports.free(size);
        }
        const text = pdfium._FPDFText_LoadPage(page);
        const textChars = text !== 0 ? pdfium._FPDFText_CountChars(text) : 0;
        if (text !== 0) pdfium._FPDFText_ClosePage(text);
        const labelBytes = pdfium._FPDF_GetPageLabel(opened, index, 0, 0);
        let label: string | null = null;
        if (labelBytes > 2) {
          const buffer = pdfium.wasmExports.malloc(labelBytes);
          try {
            pdfium._FPDF_GetPageLabel(opened, index, buffer, labelBytes);
            label = utf16(pdfium, buffer, labelBytes).trim() || null;
          } finally {
            pdfium.wasmExports.free(buffer);
          }
        }
        return { widthPt, heightPt, label, textChars: Math.max(textChars, 0) };
      });
    },
    render(index, width, height) {
      return withPage(index, (page) => {
        const bitmap = pdfium._FPDFBitmap_CreateEx(width, height, FPDF_BITMAP_BGRA, 0, 0);
        if (bitmap === 0) {
          throw new Error(`PDFium could not allocate a ${width} × ${height} bitmap`);
        }
        pdfium._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
        pdfium._FPDF_RenderPageBitmap(
          bitmap,
          page,
          0,
          0,
          width,
          height,
          0,
          FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER,
        );
        const stride = pdfium._FPDFBitmap_GetStride(bitmap);
        if (stride !== width * 4) {
          pdfium._FPDFBitmap_Destroy(bitmap);
          throw new Error(`Unexpected bitmap stride ${stride} for width ${width}`);
        }
        const pointer = pdfium._FPDFBitmap_GetBuffer(bitmap);
        let released = false;
        return {
          width,
          height,
          // Read the heap after rendering: it may have grown (and moved) meanwhile.
          data: pdfium.HEAPU8.subarray(pointer, pointer + stride * height),
          release() {
            if (released) return;
            released = true;
            pdfium._FPDFBitmap_Destroy(bitmap);
          },
        };
      });
    },
    chars(index, width, height) {
      return withPage(index, (page) => {
        const text = pdfium._FPDFText_LoadPage(page);
        if (text === 0) return [];
        // Four doubles of a character box, then two ints of a device point.
        const scratch = pdfium.wasmExports.malloc(40);
        try {
          const count = Math.max(pdfium._FPDFText_CountChars(text), 0);
          const box = scratch;
          const point = scratch + 32;
          const toDevice = (x: number, y: number): [number, number] => {
            pdfium._FPDF_PageToDevice(page, 0, 0, width, height, 0, x, y, point, point + 4);
            const ints = new Int32Array(pdfium.HEAPU8.buffer, point, 2);
            return [ints[0] ?? 0, ints[1] ?? 0];
          };
          const chars: PdfChar[] = [];
          for (let at = 0; at < count; at += 1) {
            const code = pdfium._FPDFText_GetUnicode(text, at);
            // Postgres holds neither NUL nor lone surrogates in text and jsonb.
            const char =
              code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
                ? String.fromCodePoint(code)
                : '\uFFFD';
            const generated = pdfium._FPDFText_IsGenerated(text, at) === 1;
            const unmapped = pdfium._FPDFText_HasUnicodeMapError(text, at) === 1;
            let rect: PdfChar['box'] = null;
            if (
              !generated &&
              pdfium._FPDFText_GetCharBox(text, at, box, box + 8, box + 16, box + 24)
            ) {
              const [left = 0, right = 0, bottom = 0, top = 0] = new Float64Array(
                pdfium.HEAPU8.buffer,
                box,
                4,
              );
              const [x1, y1] = toDevice(left, top);
              const [x2, y2] = toDevice(right, bottom);
              rect = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
            }
            chars.push({ char, generated, unmapped, box: rect });
          }
          return chars;
        } finally {
          pdfium.wasmExports.free(scratch);
          pdfium._FPDFText_ClosePage(text);
        }
      });
    },
    close: free,
  };
}
