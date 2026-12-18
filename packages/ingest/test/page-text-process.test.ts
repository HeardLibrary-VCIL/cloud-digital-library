import { getPageText, listDerivatives, listFileSetSteps, pageTexts } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { textKey } from '@cdl/iiif-image/pairtree';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handlePage } from '../src/process/pdf/page.js';
import { UnreadableTextError, type TextDetector } from '../src/process/pdf/text.js';
import type { PageItem, PagesResult } from '../src/process/events.js';
import { SCANNED_LINES, scannedPdf, threePagePdf } from './pdf-fixtures.js';
import {
  approvedBatch,
  BUCKETS,
  harness,
  processBatch,
  recordedDetector,
  type Harness,
} from './process-support.js';
import { csv, fileRow } from './support.js';

/** S16e (ADR 0036): the page step reads each page's text layer, or has Textract read the page. */

let t: TestDatabase;
let h: Harness;
beforeAll(async () => {
  t = await createTestDatabase();
  h = harness(t.db);
  h.ingestibleWorkTypes = ['image', 'document'];
});
afterAll(async () => {
  await t.close();
});

let unique = 0;
const next = () => `${(unique += 1)}`;

async function ingest(file: Uint8Array, detector?: TextDetector) {
  const s = next();
  const batch = await approvedBatch(
    h,
    csv([fileRow(`T${s}`, `TF${s}`, { filename: 'doc.pdf', work_type: 'document' })]),
    { 'doc.pdf': file },
  );
  const saved = h.detector;
  if (detector !== undefined) h.detector = detector;
  try {
    const run = await processBatch(h, batch.id);
    return { ...run, fileSetId: run.outcomes[0]?.state.fileSetId ?? '' };
  } finally {
    h.detector = saved;
  }
}

describe('page text', () => {
  it('keeps a text layer, has Textract read the other pages and records the text step', async () => {
    const detector = recordedDetector('textract-photo-page.json');
    const { status, fileSetId } = await ingest(await threePagePdf(), detector);
    expect(status).toBe('completed');
    // Page 1 is born-digital; Textract reads the photograph and the blank page.
    expect(detector.calls).toBe(2);

    const rows = await t.db
      .select()
      .from(pageTexts)
      .where(eq(pageTexts.fileSetId, fileSetId))
      .orderBy(pageTexts.page);
    expect(rows.map((r) => [r.page, r.engine, r.words.length > 0, r.rawKey])).toEqual([
      [1, 'pdf:text-layer', true, null],
      [2, 'textract:DetectDocumentText', false, textKey(fileSetId, 2)],
      [3, 'textract:DetectDocumentText', false, textKey(fileSetId, 3)],
    ]);
    const layer = rows[0];
    expect(layer?.text).toBe(
      'The Colorado Chautauqua opened on the Fourth of July, 1898, with a lecture on the mountains.',
    );
    expect(layer?.confidence).toBeNull();
    // Drawn at x = 36 pt, baseline 720 pt, 10 pt type on a letter page rendered at 300 DPI.
    const [x, y, w, hgt, word, confidence] = layer?.words[0] ?? [];
    expect([word, confidence]).toEqual(['The', 100]);
    expect(x).toBeGreaterThanOrEqual(148);
    expect(x).toBeLessThanOrEqual(152);
    expect(y).toBeGreaterThan(250);
    expect((y ?? 0) + (hgt ?? 0)).toBeLessThanOrEqual(305);
    expect(w).toBeGreaterThan(40);
    for (const [wx, wy, ww, wh] of layer?.words ?? []) {
      expect(wx + ww).toBeLessThanOrEqual(2550);
      expect(wy + wh).toBeLessThanOrEqual(3300);
    }
    expect(rows[1]).toMatchObject({ text: '', words: [], confidence: null });
    // The raw response is kept for re-processing, private in the derivatives bucket.
    const raw = h.objects.get(`${BUCKETS.derivatives}/${textKey(fileSetId, 2)}`);
    expect(JSON.parse(new TextDecoder().decode(raw?.body))).toHaveProperty('Blocks');

    const steps = await listFileSetSteps(t.db, fileSetId);
    expect(steps.find((step) => step.step === 'text')).toMatchObject({
      status: 'succeeded',
      output: { pages: 3, textLayer: 1, ocr: 2, none: 0 },
    });
  });

  it('reads a scanned page through Textract into canvas pixels, in reading order', async () => {
    const detector = recordedDetector('textract-scanned-page.json');
    const { status, fileSetId } = await ingest(await scannedPdf(), detector);
    expect(status).toBe('completed');
    expect(detector.calls).toBe(1);
    const text = await getPageText(t.db, fileSetId, 1);
    expect(text?.engine).toBe('textract:DetectDocumentText');
    expect(text?.text).toBe(SCANNED_LINES.join('\n'));
    expect(text?.words.map((w) => w[4]).join(' ')).toBe(SCANNED_LINES.join(' '));
    expect(text?.confidence).toBeGreaterThan(95);
    // CHAUTAUQUA, drawn at x = 72 pt of 612: about 300 px of the 2,550 px canvas.
    const [x, y] = text?.words[0] ?? [];
    expect(Math.abs((x ?? 0) - 300)).toBeLessThan(10);
    expect(y).toBeGreaterThan(300);
    const [page] = await listDerivatives(t.db, fileSetId, 'page');
    expect(page?.attributes).not.toHaveProperty('textError');
  });

  it('keeps a page Textract cannot read without text, saying why', async () => {
    const detector: TextDetector = {
      detect: () => Promise.reject(new UnreadableTextError('UnsupportedDocumentException: no')),
    };
    const { status, fileSetId } = await ingest(await scannedPdf(), detector);
    expect(status).toBe('completed');
    expect(await getPageText(t.db, fileSetId, 1)).toBeUndefined();
    const [page] = await listDerivatives(t.db, fileSetId, 'page');
    expect(page).toMatchObject({
      status: 'complete',
      attributes: {
        textError: { code: 'text-unreadable', message: 'UnsupportedDocumentException: no' },
      },
    });
    const steps = await listFileSetSteps(t.db, fileSetId);
    expect(steps.find((step) => step.step === 'text')?.output).toMatchObject({ ocr: 0, none: 1 });
  });

  it('leaves a page pending when Textract fails for now, so the retry reads it', async () => {
    const throttled: TextDetector = {
      detect: () =>
        Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' })),
    };
    const { outcomes, fileSetId } = await ingest(await scannedPdf(), throttled);
    // The harness does not retry: the page never finished, so the cover step fails the file set.
    expect(outcomes[0]?.failed).toBe(true);
    const [page] = await listDerivatives(t.db, fileSetId, 'page');
    expect(page?.status).toBe('pending');
    expect(await getPageText(t.db, fileSetId, 1)).toBeUndefined();

    // What the RenderPages map's retry does: the page renders again and Textract reads it.
    const split = outcomes[0]?.state.results['pages'] as PagesResult;
    const list = h.objects.get(`${split.bucket}/${split.itemsKey}`);
    const [item] = JSON.parse(new TextDecoder().decode(list?.body)) as PageItem[];
    if (item === undefined) throw new Error('no page item');
    const detector = recordedDetector('textract-scanned-page.json');
    const deps = {
      db: t.db,
      store: h.store,
      mastersBucket: BUCKETS.masters,
      derivativesBucket: BUCKETS.derivatives,
      tmpDir: h.tmpDir,
      maxInputPixels: h.maxInputPixels,
      detector,
    };
    expect(await handlePage(deps, item)).toEqual({ seq: 1, status: 'complete' });
    expect((await getPageText(t.db, fileSetId, 1))?.words).toHaveLength(28);
    // A page that is complete is not read again.
    expect(await handlePage(deps, item)).toEqual({ seq: 1, status: 'skipped' });
    expect(detector.calls).toBe(1);
  });
});
