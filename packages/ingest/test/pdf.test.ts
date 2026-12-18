import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPdf, PdfError } from '../src/process/pdf/pdfium.js';
import { isGray } from '../src/process/pdf/page.js';
import { PDF_MAX_EDGE, renderSize } from '../src/process/pdf/source.js';
import { MAX_DIMENSION } from '../src/pyramid/create-tiled-tiff.js';
import { corruptPdf, encryptedPdf, threePagePdf } from './pdf-fixtures.js';

const dir = mkdtempSync(join(tmpdir(), 'cdl-pdf-test-'));
let files = 0;
function file(bytes: Uint8Array): string {
  const path = join(dir, `${(files += 1)}.pdf`);
  writeFileSync(path, bytes);
  return path;
}

describe('openPdf (PDFium WASM)', () => {
  it('reads page sizes with rotation, labels and text layers without rendering', async () => {
    const pdf = await openPdf(file(await threePagePdf()));
    try {
      expect(pdf.pageCount).toBe(3);
      const pages = [0, 1, 2].map((i) => pdf.pageInfo(i));
      expect(pages.map((p) => [p.widthPt, p.heightPt])).toEqual([
        [612, 792],
        [612, 792],
        [612, 792],
      ]);
      expect(pages.map((p) => p.label)).toEqual(['i', '1', '2']);
      expect(pages[0]?.textChars).toBeGreaterThan(50);
      expect(pages[1]?.textChars).toBe(0);
    } finally {
      pdf.close();
    }
  });

  it('renders pages as RGBA on white; text is gray, a colour image is not', async () => {
    const pdf = await openPdf(file(await threePagePdf()));
    try {
      const text = pdf.render(0, 306, 396);
      expect(text.data.length).toBe(306 * 396 * 4);
      expect([...text.data.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
      expect(isGray(text.data)).toBe(true);
      text.release();
      const scan = pdf.render(1, 306, 396);
      expect(isGray(scan.data)).toBe(false);
      scan.release();
    } finally {
      pdf.close();
    }
  });

  it('refuses password-protected PDFs as pdf-encrypted and others as pdf-unreadable', async () => {
    await expect(openPdf(file(await encryptedPdf()))).rejects.toMatchObject({
      name: 'PdfError',
      code: 'pdf-encrypted',
    });
    const corrupt = await openPdf(file(corruptPdf())).catch((error: unknown) => error);
    expect(corrupt).toBeInstanceOf(PdfError);
    expect(corrupt).toMatchObject({ code: 'pdf-unreadable' });
  });

  it('gives each document a fresh instance, so pages of one never weigh on the next', async () => {
    const path = file(await threePagePdf());
    for (let i = 0; i < 5; i += 1) {
      const pdf = await openPdf(path);
      pdf.render(0, 1275, 1650).release();
      pdf.close();
    }
  });
});

describe('renderSize', () => {
  it('renders at 300 DPI', () => {
    expect(renderSize(612, 792)).toEqual({ width: 2550, height: 3300 });
  });
  it('gives small pages a 1,500 px long edge', () => {
    expect(renderSize(144, 72)).toEqual({ width: 1500, height: 750 });
  });
  it('caps huge pages at 100 MP and a 15,000 px edge', () => {
    const tabloid600 = renderSize(2448, 3600);
    expect(tabloid600.width * tabloid600.height).toBeLessThanOrEqual(100_000_000);
    const banner = renderSize(14400, 720);
    expect(banner.width).toBeLessThanOrEqual(15000);
  });
  it("keeps to the pyramid's own edge limit", () => {
    expect(PDF_MAX_EDGE).toBe(MAX_DIMENSION);
  });
  it('fails pages without a size', () => {
    expect(() => renderSize(0, 792)).toThrow(/pdf-unreadable/);
  });
});
