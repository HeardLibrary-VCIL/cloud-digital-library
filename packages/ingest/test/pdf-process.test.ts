import {
  fileSets,
  getIiifManifestSource,
  listDerivatives,
  listFileSetSteps,
  listBatchRows,
  works,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { batchPagesKey } from '../src/layout.js';
import {
  approvedBatch,
  BUCKETS,
  harness,
  processBatch,
  processFileSet,
  type Harness,
} from './process-support.js';
import { corruptPdf, encryptedPdf, threePagePdf } from './pdf-fixtures.js';
import { csv, fileRow } from './support.js';

/** S16d (ADR 0034): PDF access files of document works through split, pages and cover. */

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

function pdfRow(work: string, file: string, filename: string, extra: Record<string, string> = {}) {
  return fileRow(work, file, { filename, work_type: 'document', ...extra });
}

async function publish(workId: string) {
  await t.db
    .update(works)
    .set({ visibility: 'public', published: true })
    .where(eq(works.id, workId));
  await t.db.execute(sql`select rebuild_work_document(${workId}::uuid)`);
}

describe('PDF access files', () => {
  it('splits a PDF into page pyramids, a cover, a download copy and page canvases', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([pdfRow(`D1-${s}`, `DF1-${s}`, 'book.pdf')]), {
      'book.pdf': await threePagePdf(),
    });
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(status).toBe('completed');
    expect(outcomes[0]?.ran).toEqual([
      'mime',
      'digest',
      'exif',
      'master',
      'pages',
      'render',
      'pyramid',
      'finalize',
    ]);
    const fileSetId = outcomes[0]?.state.fileSetId ?? '';

    const [fileSet] = await t.db.select().from(fileSets).where(eq(fileSets.id, fileSetId));
    expect(fileSet).toMatchObject({
      status: 'complete',
      mediaKind: 'pdf',
      mime: 'application/pdf',
      pageCount: 3,
      pyramidKey: pyramidKey(fileSetId),
      width: 2550,
      height: 3300,
    });

    const pages = await listDerivatives(t.db, fileSetId, 'page');
    expect(pages.map((p) => [p.seq, p.label, p.status, p.width, p.height])).toEqual([
      [1, 'i', 'complete', 2550, 3300],
      [2, '1', 'complete', 2550, 3300],
      [3, '2', 'complete', 2550, 3300],
    ]);
    expect(pages.map((p) => p.key)).toEqual(pages.map((p) => pyramidKey(p.id)));
    expect(pages.map((p) => p.attributes?.['textLayer'])).toEqual([true, false, false]);
    expect(pages.map((p) => p.attributes?.['grayscale'])).toEqual([true, false, true]);
    for (const page of pages) {
      const pyramid = h.objects.get(`${BUCKETS.derivatives}/${page.key}`);
      expect(pyramid?.metadata?.['iiif-width']).toBe('2550');
      const meta = await sharp(Buffer.from(pyramid?.body ?? new Uint8Array())).metadata();
      expect(meta.channels).toBe(page.attributes?.['grayscale'] === true ? 1 : 3);
    }
    // The cover: page 1's pyramid at the file set's own key, with the same metadata.
    const cover = h.objects.get(`${BUCKETS.derivatives}/${pyramidKey(fileSetId)}`);
    expect(cover?.body).toEqual(h.objects.get(`${BUCKETS.derivatives}/${pages[0]?.key}`)?.body);
    expect(cover?.metadata?.['iiif-height']).toBe('3300');

    const [download] = await listDerivatives(t.db, fileSetId, 'download');
    expect(download).toMatchObject({ status: 'complete', mime: 'application/pdf' });
    const copy = h.objects.get(`${BUCKETS.media}/${download?.key}`);
    expect(download?.key).toMatch(new RegExp(`^media/.+/${fileSetId}/DF1-${s}\\.pdf$`));
    expect(copy?.contentDisposition).toBe(`attachment; filename="DF1-${s}.pdf"`);
    expect(copy?.body.byteLength).toBe(download?.size);

    // The page items of the RenderPages map.
    const items = h.objects.get(`${BUCKETS.artifacts}/${batchPagesKey(batch.id, fileSetId)}`);
    expect(JSON.parse(new TextDecoder().decode(items?.body))).toHaveLength(3);

    const steps = await listFileSetSteps(t.db, fileSetId);
    expect(steps.map((step) => [step.step, step.status])).toEqual(
      expect.arrayContaining([
        ['pages', 'succeeded'],
        ['pyramid', 'succeeded'],
        ['finalize', 'succeeded'],
      ]),
    );

    const workId = outcomes[0]?.state.workId ?? '';
    await publish(workId);
    const source = await getIiifManifestSource(t.db, workId);
    expect(source?.canvases.map((c) => [c.kind, c.id, c.fileSetId, c.label])).toEqual(
      pages.map((p) => ['page', p.id, fileSetId, p.label]),
    );
    expect(source?.thumbnail).toEqual({ id: fileSetId, width: 2550, height: 3300 });
    expect(source?.renderings).toEqual([{ fileSetId, key: download?.key, label: `DF1-${s}` }]);
  });

  it('is idempotent: a restarted execution renders no page twice and keeps every page id', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([pdfRow(`D2-${s}`, `DF2-${s}`, 'book.pdf')]), {
      'book.pdf': await threePagePdf(),
    });
    const first = await processBatch(h, batch.id, 'run-1');
    const fileSetId = first.outcomes[0]?.state.fileSetId ?? '';
    const before = await listDerivatives(t.db, fileSetId, 'page');
    const again = await processBatch(h, batch.id, 'run-2');
    expect(again.start.process).toBe(false);
    // A restarted ProcessFileSet: every step returns its recorded output, pages are skipped.
    const item = first.outcomes[0]?.state;
    if (item === undefined) throw new Error('no item');
    const rerun = await processFileSet(h, item);
    expect(rerun.failed).toBe(false);
    const after = await listDerivatives(t.db, fileSetId, 'page');
    expect(after.map((p) => [p.id, p.updatedAt.toISOString()])).toEqual(
      before.map((p) => [p.id, p.updatedAt.toISOString()]),
    );
  });

  it('fails password-protected and corrupt PDFs with their codes; the batch goes on', async () => {
    const s = next();
    const batch = await approvedBatch(
      h,
      csv([
        pdfRow(`D3-${s}`, `DF3-${s}`, 'locked.pdf'),
        pdfRow(`D4-${s}`, `DF4-${s}`, 'corrupt.pdf'),
        pdfRow(`D5-${s}`, `DF5-${s}`, 'fine.pdf'),
      ]),
      {
        'locked.pdf': await encryptedPdf(),
        'corrupt.pdf': corruptPdf(),
        'fine.pdf': await threePagePdf(),
      },
    );
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(status).toBe('completed_with_errors');
    expect(outcomes.map((o) => o.failed)).toEqual([true, true, false]);
    const rows = await listBatchRows(t.db, batch.id, { limit: 10 });
    expect(rows.items.map((row) => [row.status, row.errors[0]?.code])).toEqual([
      ['failed', 'pdf-encrypted'],
      ['failed', 'pdf-unreadable'],
      ['completed', undefined],
    ]);
  });

  it('fails the file set with pdf-page-failed when a page never finished', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([pdfRow(`D6-${s}`, `DF6-${s}`, 'book.pdf')]), {
      'book.pdf': await threePagePdf(),
    });
    h.failPages.add(2);
    try {
      const { outcomes } = await processBatch(h, batch.id);
      expect(outcomes[0]?.failed).toBe(true);
      const rows = await listBatchRows(t.db, batch.id, { limit: 10 });
      expect(rows.items[0]?.errors[0]?.code).toBe('pdf-page-failed');
      expect(rows.items[0]?.errors[0]?.message).toContain(
        '2 of 3 pages were rendered; page 2 did not finish',
      );
      const workId = outcomes[0]?.state.workId ?? '';
      await publish(workId);
      expect(await getIiifManifestSource(t.db, workId)).toBeUndefined();
    } finally {
      h.failPages.clear();
    }
  });
});
