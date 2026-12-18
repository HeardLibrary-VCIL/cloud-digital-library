import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { degrees, PDFDocument, PDFHexString, PDFName, rgb, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { openPdf } from '../src/process/pdf/pdfium.js';

/**
 * PDFs for the S16d tests, generated with pdf-lib (MIT) so their content is in the code rather
 * than in binary fixtures.
 */

const LETTER: [number, number] = [612, 792];

const TEXT =
  'The Colorado Chautauqua opened on the Fourth of July, 1898, with a lecture on the mountains.';

/**
 * Three pages: a born-digital page with a text layer (labelled `i`), a "scanned" page (a colour
 * image, no text; labelled `1`) and a blank landscape page stored rotated by 90° (labelled `2`).
 */
export async function threePagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const text = doc.addPage(LETTER);
  text.drawText(TEXT, { x: 36, y: 720, size: 10, font, color: rgb(0, 0, 0) });
  const scan = doc.addPage(LETTER);
  const photo = await sharp({
    create: { width: 64, height: 48, channels: 3, background: { r: 180, g: 40, b: 30 } },
  })
    .jpeg()
    .toBuffer();
  const image = await doc.embedJpg(photo);
  scan.drawImage(image, { x: 72, y: 72, width: 468, height: 351 });
  const blank = doc.addPage([792, 612]);
  blank.setRotation(degrees(90));
  doc.catalog.set(
    PDFName.of('PageLabels'),
    doc.context.obj({ Nums: [0, { S: PDFName.of('r') }, 1, { S: PDFName.of('D') }] }),
  );
  return doc.save();
}

/** A book of `pages` letter pages, each with a line of text and its number: the synthetic book. */
export async function bookPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (let n = 1; n <= pages; n += 1) {
    const page = doc.addPage(LETTER);
    page.drawText(`Page ${n}. ${TEXT}`, { x: 54, y: 700, size: 11, font });
    page.drawText(String(n), { x: 300, y: 40, size: 10, font });
  }
  return doc.save();
}

/**
 * One poster page of 34 × 50 in with a colour photograph across it: at 300 DPI it would be
 * 153 megapixels, so it renders at the 100-megapixel cap, the largest page the page step makes.
 */
export async function posterPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([2448, 3600]);
  const photo = await sharp({
    create: {
      width: 1200,
      height: 1765,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
      noise: { type: 'gaussian', mean: 128, sigma: 60 },
    },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  page.drawImage(await doc.embedJpg(photo), { x: 0, y: 0, width: 2448, height: 3600 });
  return doc.save();
}

/**
 * A PDF that needs a password: a standard security handler (RC4, revision 2) whose user entry
 * matches no password, so PDFium cannot open it without one.
 */
export async function encryptedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage(LETTER);
  const bytes = (seed: number) =>
    PDFHexString.of(
      Array.from({ length: 32 }, (_, i) =>
        ((i * 37 + seed) % 256).toString(16).padStart(2, '0'),
      ).join(''),
    );
  const encrypt = doc.context.register(
    doc.context.obj({
      Filter: PDFName.of('Standard'),
      V: 1,
      R: 2,
      O: bytes(11),
      U: bytes(97),
      P: -44,
    }),
  );
  doc.context.trailerInfo.Encrypt = encrypt;
  doc.context.trailerInfo.ID = doc.context.obj([bytes(5), bytes(5)]);
  return doc.save({ useObjectStreams: false });
}

/** Something that sniffs as a PDF (its header) but is not one. */
export function corruptPdf(): Uint8Array {
  return new TextEncoder().encode(
    '%PDF-1.7\n%âã\n1 0 obj\n<< /Type /Catalog \nthis is not a PDF\n',
  );
}

/** The lines of the scanned page (`scannedPdf`), as OCR should read them. */
export const SCANNED_LINES = [
  'CHAUTAUQUA ASSEMBLY OF COLORADO',
  'Programme for the opening week, July 1898.',
  'Monday: lecture on the geology of the Flatirons.',
  'Tuesday: concert by the Boulder Band at the auditorium.',
] as const;

/**
 * A "scanned" letter page (S16e): a page of text rendered by PDFium at 150 DPI as a grayscale
 * JPEG. Rendering through PDFium (not a system font) keeps the image the same on every machine.
 */
async function scannedPageJpeg(): Promise<Buffer> {
  const source = await PDFDocument.create();
  const font = await source.embedFont(StandardFonts.Helvetica);
  const bold = await source.embedFont(StandardFonts.HelveticaBold);
  const typed = source.addPage(LETTER);
  SCANNED_LINES.forEach((line, at) => {
    typed.drawText(line, {
      x: 72,
      y: 700 - at * 28,
      size: at === 0 ? 18 : 14,
      font: at === 0 ? bold : font,
    });
  });
  const dir = await mkdtemp(join(tmpdir(), 'cdl-scan-'));
  try {
    const path = join(dir, 'typed.pdf');
    await writeFile(path, await source.save());
    const pdf = await openPdf(path);
    try {
      const page = pdf.render(0, 1275, 1650);
      return await sharp(page.data, { raw: { width: 1275, height: 1650, channels: 4 } })
        .removeAlpha()
        .toColourspace('b-w')
        .jpeg({ quality: 85 })
        .toBuffer();
    } finally {
      pdf.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * `pages` scanned letter pages (one by default): the scanned page embedded as an image on each,
 * so the PDF has no text layer and only OCR can read it. The image is stored once, so a
 * 1,000-page book stays small.
 */
export async function scannedPdf(pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const image = await doc.embedJpg(await scannedPageJpeg());
  for (let n = 0; n < pages; n += 1) {
    doc.addPage(LETTER).drawImage(image, { x: 0, y: 0, width: LETTER[0], height: LETTER[1] });
  }
  return doc.save();
}

/** One page of text stored rotated by 90° (S16e: word boxes follow the rotation). */
export async function rotatedTextPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage(LETTER);
  page.drawText(TEXT, { x: 36, y: 720, size: 10, font });
  page.setRotation(degrees(90));
  return doc.save();
}
