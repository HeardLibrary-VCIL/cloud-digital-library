import {
  DetectDocumentTextCommand,
  TextractServiceException,
  type Block,
  type DetectDocumentTextCommandOutput,
  type TextractClient,
} from '@aws-sdk/client-textract';
import type { PageTextInput, PageWord } from '@cdl/db';
import sharp from 'sharp';
import type { PdfChar } from './pdfium.js';
import { TEXT_LAYER_MIN_CHARS } from './source.js';

/**
 * Page text (S16e, ADR 0036): a page that has a usable text layer keeps the PDF's own text (free,
 * exact); any other page is read by Amazon Textract's `DetectDocumentText` from the very image
 * the page step pyramids, so a word's box maps to the canvas by a multiplication. Words are kept
 * in reading order as `[x, y, w, h, word, confidence]` in canvas pixels.
 */

/** Textract's sync limits for an image: 10 MB and 10,000 px on either edge. */
export const OCR_MAX_BYTES = 10 * 1024 * 1024;
export const OCR_MAX_EDGE = 10_000;
/** JPEG qualities tried in turn at full size; smaller sizes are encoded at the last. */
const OCR_QUALITIES = [90, 75] as const;
/** A page image is scaled down to fit `OCR_MAX_BYTES`, but no shorter than this on its long edge. */
export const OCR_MIN_EDGE = 2000;
/** Scale-downs tried before giving up. */
const OCR_SHRINKS = 4;
/** A text layer with more broken characters than this share is read by OCR instead. */
const MAX_BROKEN_SHARE = 0.1;

/** DetectDocumentText behind an interface, so the page step runs on recorded responses in tests. */
export interface TextDetector {
  /** The response for a JPEG or PNG image. */
  detect(image: Uint8Array): Promise<DetectDocumentTextCommandOutput>;
}

/** Textract errors that mean the image is the problem: the page is kept without text. */
const UNREADABLE = [
  'BadDocumentException',
  'DocumentTooLargeException',
  'InvalidParameterException',
  'UnsupportedDocumentException',
];

/** OCR that cannot read a page: the page is complete without text (`textError` says why). */
export class UnreadableTextError extends Error {
  override readonly name = 'UnreadableTextError';
}

export function textractDetector(client: TextractClient): TextDetector {
  return {
    async detect(image) {
      try {
        return await client.send(new DetectDocumentTextCommand({ Document: { Bytes: image } }));
      } catch (error) {
        if (error instanceof TextractServiceException && UNREADABLE.includes(error.name)) {
          throw new UnreadableTextError(`${error.name}: ${error.message}`);
        }
        throw error;
      }
    },
  };
}

/** Rounds to whole pixels and clamps to the canvas. */
function box(
  left: number,
  top: number,
  right: number,
  bottom: number,
  width: number,
  height: number,
): [number, number, number, number] {
  const x = Math.min(Math.max(Math.floor(left), 0), width);
  const y = Math.min(Math.max(Math.floor(top), 0), height);
  const x2 = Math.min(Math.max(Math.ceil(right), x), width);
  const y2 = Math.min(Math.max(Math.ceil(bottom), y), height);
  return [x, y, x2 - x, y2 - y];
}

/** Characters that carry no text of their own: replacement, private use, controls. */
const BROKEN = /[\uFFFD\uE000-\uF8FF\p{Cc}]/u;
const SPACE = /\s/u;

/** What a page's text layer holds, and whether it is worth keeping instead of OCR. */
export interface TextLayer {
  readonly text: string;
  readonly words: PageWord[];
  /** Enough real characters, and few broken ones (a font without a Unicode map). */
  readonly usable: boolean;
}

/**
 * The words and text of a page's text layer: a word is a run of characters between spaces or
 * line breaks (PDFium's own or generated ones), its box the union of its characters' boxes.
 */
export function textLayerOf(chars: readonly PdfChar[], width: number, height: number): TextLayer {
  const words: PageWord[] = [];
  const lines: string[][] = [[]];
  let word = '';
  let rect: [number, number, number, number] | null = null;
  let real = 0;
  let broken = 0;
  const endWord = () => {
    if (word !== '' && rect !== null) {
      words.push([...box(...rect, width, height), word, 100]);
      lines.at(-1)?.push(word);
    }
    word = '';
    rect = null;
  };
  for (const c of chars) {
    if (c.char === '\n' || c.char === '\r') {
      endWord();
      if (lines.at(-1)?.length !== 0) lines.push([]);
      continue;
    }
    if (c.generated || SPACE.test(c.char)) {
      endWord();
      continue;
    }
    real += 1;
    if (c.unmapped || BROKEN.test(c.char)) {
      broken += 1;
      continue;
    }
    if (c.box === null) continue;
    word += c.char;
    const [l, t, r, b] = c.box;
    rect =
      rect === null
        ? [l, t, r, b]
        : [Math.min(rect[0], l), Math.min(rect[1], t), Math.max(rect[2], r), Math.max(rect[3], b)];
  }
  endWord();
  const text = lines
    .map((line) => line.join(' '))
    .filter((line) => line !== '')
    .join('\n');
  return {
    text,
    words,
    usable: real >= TEXT_LAYER_MIN_CHARS && broken / real <= MAX_BROKEN_SHARE,
  };
}

/**
 * The page image Textract reads: the rendered page as a JPEG at the best quality that fits
 * Textract's size limit, scaled down only when an edge is above its 10,000 px or when even
 * quality 75 is too large (a photograph-heavy poster), then by the share of the area the size
 * calls for, down to `OCR_MIN_EDGE`. `scale` maps the JPEG back to the canvas (Textract's boxes
 * are relative, so it is only reported).
 */
export async function ocrImage(
  page: {
    readonly data: Uint8Array;
    readonly width: number;
    readonly height: number;
    readonly grayscale: boolean;
  },
  maxBytes = OCR_MAX_BYTES,
): Promise<{ readonly jpeg: Uint8Array; readonly scale: number }> {
  const long = Math.max(page.width, page.height);
  const encode = async (scale: number, quality: number) => {
    let image = sharp(page.data, {
      raw: { width: page.width, height: page.height, channels: 4 },
      limitInputPixels: false,
      unlimited: true,
    }).removeAlpha();
    if (scale < 1) {
      image = image.resize({
        width: Math.max(1, Math.round(page.width * scale)),
        height: Math.max(1, Math.round(page.height * scale)),
      });
    }
    if (page.grayscale) image = image.toColourspace('b-w');
    return image.jpeg({ quality }).toBuffer();
  };
  let scale = Math.min(1, OCR_MAX_EDGE / long);
  let bytes = 0;
  for (let shrink = 0; shrink <= OCR_SHRINKS; shrink += 1) {
    for (const quality of shrink === 0 ? OCR_QUALITIES : OCR_QUALITIES.slice(-1)) {
      const jpeg = await encode(scale, quality);
      if (jpeg.byteLength <= maxBytes) return { jpeg: new Uint8Array(jpeg), scale };
      bytes = jpeg.byteLength;
    }
    if (long * scale <= OCR_MIN_EDGE) break;
    // JPEG size goes roughly with the area: shrink by the area the limit allows, and some.
    scale = Math.max(scale * Math.min(0.9 * Math.sqrt(maxBytes / bytes), 0.9), OCR_MIN_EDGE / long);
  }
  throw new UnreadableTextError(
    `The page image is above Textract's ${Math.round(maxBytes / 2 ** 20)} MB even at ` +
      `${Math.round(long * scale)} px on its long edge`,
  );
}

/**
 * The words (in reading order: the page's lines in Textract's order, each line's words in turn)
 * and text of a DetectDocumentText response, boxes on a `width` × `height` canvas.
 */
export function fromTextract(
  response: Pick<DetectDocumentTextCommandOutput, 'Blocks'>,
  width: number,
  height: number,
): Omit<PageTextInput, 'rawKey'> {
  const blocks = response.Blocks ?? [];
  const byId = new Map(blocks.flatMap((b) => (b.Id !== undefined ? [[b.Id, b] as const] : [])));
  const children = (block: Block) =>
    (block.Relationships ?? [])
      .filter((r) => r.Type === 'CHILD')
      .flatMap((r) => r.Ids ?? [])
      .flatMap((id) => {
        const child = byId.get(id);
        return child !== undefined ? [child] : [];
      });
  const page = blocks.find((b) => b.BlockType === 'PAGE');
  const lines =
    page !== undefined
      ? children(page).filter((b) => b.BlockType === 'LINE')
      : blocks.filter((b) => b.BlockType === 'LINE');
  const words: PageWord[] = [];
  const text: string[] = [];
  for (const line of lines) {
    const lineWords = children(line).filter((b) => b.BlockType === 'WORD');
    for (const word of lineWords) {
      const bounds = word.Geometry?.BoundingBox;
      const value = word.Text?.trim() ?? '';
      if (bounds === undefined || value === '') continue;
      const left = (bounds.Left ?? 0) * width;
      const top = (bounds.Top ?? 0) * height;
      words.push([
        ...box(
          left,
          top,
          left + (bounds.Width ?? 0) * width,
          top + (bounds.Height ?? 0) * height,
          width,
          height,
        ),
        value,
        Math.round((word.Confidence ?? 0) * 10) / 10,
      ]);
    }
    const value = line.Text?.trim() ?? '';
    if (value !== '') text.push(value);
  }
  const confidence =
    words.length > 0
      ? Math.round((words.reduce((sum, w) => sum + w[5], 0) / words.length) * 10) / 10
      : null;
  return { engine: 'textract:DetectDocumentText', text: text.join('\n'), words, confidence };
}
