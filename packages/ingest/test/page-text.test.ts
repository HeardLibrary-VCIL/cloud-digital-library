import {
  DetectDocumentTextCommand,
  TextractClient,
  TextractServiceException,
} from '@aws-sdk/client-textract';
import { mockClient } from 'aws-sdk-client-mock';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { openPdf, type PdfChar } from '../src/process/pdf/pdfium.js';
import {
  fromTextract,
  OCR_MAX_EDGE,
  OCR_MIN_EDGE,
  ocrImage,
  textLayerOf,
  textractDetector,
  UnreadableTextError,
} from '../src/process/pdf/text.js';
import { SCANNED_LINES, rotatedTextPdf, threePagePdf } from './pdf-fixtures.js';

/** S16e (ADR 0036): text layers, the page image Textract reads and its responses. */

const recorded = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures', 'recorded', name), 'utf8'),
  ) as Parameters<typeof fromTextract>[0];

const dir = mkdtempSync(join(tmpdir(), 'cdl-text-test-'));
let files = 0;
function file(bytes: Uint8Array): string {
  const path = join(dir, `${(files += 1)}.pdf`);
  writeFileSync(path, bytes);
  return path;
}

const char = (
  c: string,
  box: PdfChar['box'] = [0, 0, 10, 10],
  extra: Partial<PdfChar> = {},
): PdfChar => ({ char: c, generated: false, unmapped: false, box, ...extra });

describe('textLayerOf', () => {
  it('splits words at spaces and line breaks and unions their character boxes', () => {
    const chars = [
      char('H', [10, 20, 18, 32]),
      char('i', [18, 22, 22, 32]),
      char(' ', null, { generated: true }),
      char('a', [30, 24, 36, 32]),
      char('\r', null, { generated: true }),
      char('\n', null, { generated: true }),
      char('b', [10, 40, 16, 52]),
      char('c', [16, 40, 22, 60]),
    ];
    const layer = textLayerOf(chars, 100, 100);
    expect(layer.words).toEqual([
      [10, 20, 12, 12, 'Hi', 100],
      [30, 24, 6, 8, 'a', 100],
      [10, 40, 12, 20, 'bc', 100],
    ]);
    expect(layer.text).toBe('Hi a\nbc');
    // Too few characters to count as a text layer.
    expect(layer.usable).toBe(false);
  });

  it('clamps boxes to the canvas', () => {
    expect(textLayerOf([char('x', [-5, 90, 20, 130])], 100, 100).words).toEqual([
      [0, 90, 20, 10, 'x', 100],
    ]);
  });

  it('refuses a layer of broken characters (a font without a Unicode map) for OCR', () => {
    const word = (c: string, extra: Partial<PdfChar> = {}) =>
      Array.from({ length: 60 }, () => char(c, [0, 0, 1, 1], extra));
    expect(textLayerOf(word('a'), 10, 10).usable).toBe(true);
    expect(textLayerOf(word('\uFFFD'), 10, 10).usable).toBe(false);
    expect(textLayerOf(word('\u0001'), 10, 10).usable).toBe(false);
    expect(textLayerOf(word('a', { unmapped: true }), 10, 10).usable).toBe(false);
    // A few broken characters among many good ones are dropped from the words.
    const mixed = textLayerOf([...word('a'), char('\uFFFD', [0, 0, 1, 1])], 10, 10);
    expect(mixed.usable).toBe(true);
    expect(mixed.words[0]?.[4]).toHaveLength(60);
  });
});

describe('PdfDocument.chars', () => {
  it('gives each character of a text layer with its box in render pixels', async () => {
    const pdf = await openPdf(file(await threePagePdf()));
    try {
      const layer = textLayerOf(pdf.chars(0, 2550, 3300), 2550, 3300);
      expect(layer.usable).toBe(true);
      expect(layer.words.map((w) => w[4]).slice(0, 3)).toEqual(['The', 'Colorado', 'Chautauqua']);
      // A scanned page has no characters.
      expect(pdf.chars(1, 2550, 3300)).toEqual([]);
    } finally {
      pdf.close();
    }
  });

  it('applies the page rotation, as rendering does', async () => {
    const pdf = await openPdf(file(await rotatedTextPdf()));
    try {
      const info = pdf.pageInfo(0);
      expect([info.widthPt, info.heightPt]).toEqual([792, 612]);
      const layer = textLayerOf(pdf.chars(0, 3300, 2550), 3300, 2550);
      expect(layer.words.length).toBeGreaterThan(10);
      for (const [x, y, w, h] of layer.words) {
        // The line runs down the rotated page: words are taller than wide.
        expect(h).toBeGreaterThan(w / 3);
        expect(x + w).toBeLessThanOrEqual(3300);
        expect(y + h).toBeLessThanOrEqual(2550);
      }
      const ys = layer.words.map((w) => w[1]);
      expect(ys).toEqual([...ys].sort((a, b) => a - b));
    } finally {
      pdf.close();
    }
  });
});

describe('ocrImage', () => {
  const page = (width: number, height: number, value = 255) => ({
    data: new Uint8Array(width * height * 4).fill(value),
    width,
    height,
  });

  it('encodes a gray page as a one-channel JPEG at full size', async () => {
    const image = await ocrImage({ ...page(300, 200), grayscale: true });
    expect(image.scale).toBe(1);
    const meta = await sharp(image.jpeg).metadata();
    expect([meta.format, meta.width, meta.height, meta.channels]).toEqual(['jpeg', 300, 200, 1]);
  });

  it('scales a photograph-heavy page down until it fits the size limit', async () => {
    const width = 3000;
    const height = 2400;
    const noise = await sharp({
      create: {
        width,
        height,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 1 },
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .raw()
      .toBuffer();
    const limit = 3 * 1024 * 1024;
    const image = await ocrImage(
      { data: new Uint8Array(noise), width, height, grayscale: false },
      limit,
    );
    expect(image.jpeg.byteLength).toBeLessThanOrEqual(limit);
    expect(image.scale).toBeLessThan(1);
    expect(image.scale * width).toBeGreaterThanOrEqual(OCR_MIN_EDGE - 1);
    // Below the shortest edge OCR may read, it gives up.
    await expect(
      ocrImage({ data: new Uint8Array(noise), width, height, grayscale: false }, 10_000),
    ).rejects.toBeInstanceOf(UnreadableTextError);
  });

  it("scales a page down to Textract's longest edge", async () => {
    const image = await ocrImage({ ...page(OCR_MAX_EDGE * 2, 10), grayscale: false });
    expect(image.scale).toBe(0.5);
    const meta = await sharp(image.jpeg).metadata();
    expect([meta.width, meta.height, meta.channels]).toEqual([OCR_MAX_EDGE, 5, 3]);
  });
});

describe('fromTextract', () => {
  it('maps a recorded response to canvas pixels, line by line', () => {
    const text = fromTextract(recorded('textract-scanned-page.json'), 2550, 3300);
    expect(text.engine).toBe('textract:DetectDocumentText');
    expect(text.text.split('\n')).toEqual(SCANNED_LINES);
    expect(text.words).toHaveLength(28);
    // Left 0.1186, Top 0.0993, Width 0.2101, Height 0.0181 of the page.
    expect(text.words[0]).toEqual([302, 327, 536, 61, 'CHAUTAUQUA', 100]);
    expect(text.confidence).toBeGreaterThan(95);
    for (const [, , , , , confidence] of text.words) {
      expect(confidence).toBeGreaterThanOrEqual(0);
      expect(confidence).toBeLessThanOrEqual(100);
    }
  });

  it('gives no words for a page without text', () => {
    expect(fromTextract(recorded('textract-photo-page.json'), 2550, 3300)).toEqual({
      engine: 'textract:DetectDocumentText',
      text: '',
      words: [],
      confidence: null,
    });
  });
});

describe('textractDetector', () => {
  it('sends the image bytes and maps unreadable images to UnreadableTextError', async () => {
    const mock = mockClient(TextractClient);
    const client = new TextractClient({ region: 'us-east-1' });
    const detector = textractDetector(client);
    mock.on(DetectDocumentTextCommand).resolves({ Blocks: [] });
    await expect(detector.detect(new Uint8Array([1, 2]))).resolves.toMatchObject({ Blocks: [] });
    expect(mock.commandCalls(DetectDocumentTextCommand)[0]?.args[0].input).toEqual({
      Document: { Bytes: new Uint8Array([1, 2]) },
    });
    const refusal = (name: string) =>
      new TextractServiceException({ name, $fault: 'client', $metadata: {}, message: 'no' });
    mock.reset();
    mock.on(DetectDocumentTextCommand).rejects(refusal('UnsupportedDocumentException'));
    await expect(detector.detect(new Uint8Array())).rejects.toBeInstanceOf(UnreadableTextError);
    // Throttling and the like are left to the retries.
    mock.reset();
    mock.on(DetectDocumentTextCommand).rejects(refusal('ThrottlingException'));
    await expect(detector.detect(new Uint8Array())).rejects.toMatchObject({
      name: 'ThrottlingException',
    });
    mock.restore();
  });
});
