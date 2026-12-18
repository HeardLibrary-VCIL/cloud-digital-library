import {
  fileSets,
  getIiifManifestSource,
  listBatchRows,
  listDerivatives,
  listFileSetSteps,
  works,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { batchPagesKey } from '../src/layout.js';
import {
  readTiffDirectories,
  tiffPages,
  TiffStructureError,
} from '../src/process/tiff/directories.js';
import { multiPageTiff, pyramidTiff } from './image-fixtures.js';
import {
  approvedBatch,
  BUCKETS,
  harness,
  processBatch,
  processFileSet,
  type Harness,
} from './process-support.js';
import { csv, fileRow, fixture } from './support.js';

/** S16h (ADR 0037): multi-page TIFF access files of image works, paged like PDFs (ADR 0034). */

const RED = { r: 200, g: 20, b: 20 };
const GREEN = { r: 20, g: 200, b: 20 };
const BLUE = { r: 20, g: 20, b: 200 };

const reader = (bytes: Uint8Array) => (offset: number, length: number) =>
  Promise.resolve(bytes.subarray(offset, offset + length));

/**
 * A big-endian classic TIFF of directories only (no image data): each `[width, height,
 * subfileType]`, chained in order. Enough for the directory walker.
 */
function bigEndianTiff(directories: readonly (readonly [number, number, number])[]): Uint8Array {
  const entries = 3;
  const size = 2 + entries * 12 + 4;
  const bytes = new Uint8Array(8 + directories.length * size);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4d, 0x4d], 0);
  view.setUint16(2, 42);
  view.setUint32(4, 8);
  directories.forEach(([width, height, subfile], i) => {
    const at = 8 + i * size;
    view.setUint16(at, entries);
    for (const [n, tag, value] of [
      [0, 254, subfile],
      [1, 256, width],
      [2, 257, height],
    ] as const) {
      const entry = at + 2 + n * 12;
      view.setUint16(entry, tag);
      view.setUint16(entry + 2, 4);
      view.setUint32(entry + 4, 1);
      view.setUint32(entry + 8, value);
    }
    view.setUint32(at + 2 + entries * 12, i + 1 < directories.length ? at + size : 0);
  });
  return bytes;
}

describe('TIFF directories', () => {
  it('lists the pages of a multi-page TIFF', async () => {
    const tiff = await multiPageTiff(40, 30, [RED, GREEN, BLUE]);
    const directories = await readTiffDirectories(reader(tiff));
    expect(directories).toEqual([
      { index: 0, width: 40, height: 30, auxiliary: false },
      { index: 1, width: 40, height: 30, auxiliary: false },
      { index: 2, width: 40, height: 30, auxiliary: false },
    ]);
    expect(tiffPages(directories)).toHaveLength(3);
  });

  it('counts a pyramid TIFF (reduced-resolution directories) as one page', async () => {
    const directories = await readTiffDirectories(reader(await pyramidTiff(2000, 1500)));
    expect(directories.map((d) => [d.width, d.auxiliary])).toEqual([
      [2000, false],
      [1000, true],
      [500, true],
      [250, true],
    ]);
    expect(tiffPages(directories)).toEqual([directories[0]]);
  });

  it('reads BigTIFF and big-endian TIFFs, and skips masks', async () => {
    const big = await sharp(await multiPageTiff(20, 10, [RED, GREEN]), { pages: -1 })
      .tiff({ bigtiff: true })
      .toBuffer();
    expect(big[2]).toBe(43);
    expect(tiffPages(await readTiffDirectories(reader(big))).map((d) => d.index)).toEqual([0, 1]);

    const motorola = bigEndianTiff([
      [600, 800, 2],
      [600, 800, 2],
      [600, 800, 4],
      [150, 200, 1],
    ]);
    const directories = await readTiffDirectories(reader(motorola));
    expect(directories.map((d) => [d.width, d.height, d.auxiliary])).toEqual([
      [600, 800, false],
      [600, 800, false],
      [600, 800, true],
      [150, 200, true],
    ]);
  });

  it('refuses a file that is not a TIFF, a looping chain and a directory past the end', async () => {
    await expect(readTiffDirectories(reader(fixture('tiny.png')))).rejects.toThrow(
      TiffStructureError,
    );
    const looping = bigEndianTiff([
      [10, 10, 0],
      [10, 10, 0],
    ]);
    // The second directory (8 + 42 bytes in) points back at the first.
    new DataView(looping.buffer).setUint32(8 + 42 + 2 + 36, 8);
    await expect(readTiffDirectories(reader(looping))).rejects.toThrow(/loops/);
    const short = bigEndianTiff([[10, 10, 0]]);
    new DataView(short.buffer).setUint32(4, 4096);
    await expect(readTiffDirectories(reader(short))).rejects.toThrow(/outside the file/);
  });
});

describe('multi-page TIFF access files', () => {
  let t: TestDatabase;
  let h: Harness;
  beforeAll(async () => {
    t = await createTestDatabase();
    h = harness(t.db);
  });
  afterAll(async () => {
    await t.close();
  });

  let unique = 0;
  const next = () => `${(unique += 1)}`;

  async function publish(workId: string) {
    await t.db
      .update(works)
      .set({ visibility: 'public', published: true })
      .where(eq(works.id, workId));
    await t.db.execute(sql`select rebuild_work_document(${workId}::uuid)`);
  }

  it('pages a three-page TIFF: page pyramids, a cover, a page count and page canvases', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([fileRow(`T1-${s}`, `TF1-${s}`)]), {
      [`TF1-${s}.tif`]: await multiPageTiff(40, 30, [RED, GREEN, BLUE]),
    });
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(status).toBe('completed');
    expect(outcomes[0]?.ran.join(' ')).toBe(
      'mime digest exif master pages render pyramid finalize',
    );
    const fileSetId = outcomes[0]?.state.fileSetId ?? '';

    const pages = await listDerivatives(t.db, fileSetId, 'page');
    expect(pages.map((p) => [p.seq, p.label, p.status, p.width, p.height])).toEqual([
      [1, 'p. 1', 'complete', 40, 30],
      [2, 'p. 2', 'complete', 40, 30],
      [3, 'p. 3', 'complete', 40, 30],
    ]);
    expect(pages.map((p) => p.attributes?.['directory'])).toEqual([0, 1, 2]);
    // Each page is its own pyramid, of its own directory.
    const colours = await Promise.all(
      pages.map(async (page) => {
        const pyramid = h.objects.get(`${BUCKETS.derivatives}/${page.key}`);
        expect(pyramid?.metadata?.['iiif-width']).toBe('40');
        const { dominant } = await sharp(pyramid?.body).stats();
        return [dominant.r > 128, dominant.g > 128, dominant.b > 128];
      }),
    );
    expect(colours).toEqual([
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ]);
    const items = h.objects.get(`${BUCKETS.artifacts}/${batchPagesKey(batch.id, fileSetId)}`);
    expect(
      (JSON.parse(new TextDecoder().decode(items?.body)) as { directory: number }[]).map(
        (item) => item.directory,
      ),
    ).toEqual([0, 1, 2]);

    // The cover is page 1; the file set is an image with three pages.
    const [set] = await t.db.select().from(fileSets).where(eq(fileSets.id, fileSetId));
    expect(set).toMatchObject({
      status: 'complete',
      mediaKind: 'image',
      mime: 'image/tiff',
      pageCount: 3,
      pyramidKey: pyramidKey(fileSetId),
      width: 40,
      height: 30,
    });
    expect(
      (await listFileSetSteps(t.db, fileSetId)).map((step) => [step.step, step.status]),
    ).toEqual(
      expect.arrayContaining([
        ['pages', 'succeeded'],
        ['pyramid', 'succeeded'],
      ]),
    );

    // The manifest has a canvas per page, not one for the file set.
    const workId = outcomes[0]?.state.workId ?? '';
    await publish(workId);
    const manifest = await getIiifManifestSource(t.db, workId);
    expect(manifest?.canvases.map((c) => [c.kind, c.id, c.fileSetId, c.label])).toEqual(
      pages.map((p) => ['page', p.id, fileSetId, p.label]),
    );
    expect(manifest?.thumbnail?.id).toBe(fileSetId);
    expect(manifest?.renderings).toEqual([]);

    // Processing it again changes nothing: the pages keep their ids.
    const first = outcomes[0];
    if (first === undefined) throw new Error('no outcome');
    expect((await processFileSet(h, first.state)).failed).toBe(false);
    expect((await listDerivatives(t.db, fileSetId, 'page')).map((p) => p.id)).toEqual(
      pages.map((p) => p.id),
    );
  });

  it('keeps a one-page TIFF (a pyramid TIFF too) on the pyramid step', async () => {
    const s = next();
    const batch = await approvedBatch(
      h,
      csv([fileRow(`T2-${s}`, `TF2-${s}`), fileRow(`T3-${s}`, `TF3-${s}`)]),
      {
        [`TF2-${s}.tif`]: fixture('tiny.tif'),
        [`TF3-${s}.tif`]: await pyramidTiff(600, 400),
      },
    );
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(status).toBe('completed');
    for (const outcome of outcomes) {
      expect(outcome.ran.join(' ')).toBe('mime digest exif master pages pyramid finalize');
      const fileSetId = outcome.state.fileSetId;
      expect(await listDerivatives(t.db, fileSetId, 'page')).toEqual([]);
      const steps = await listFileSetSteps(t.db, fileSetId);
      expect(steps.find((step) => step.step === 'pages')?.status).toBe('skipped');
      const [set] = await t.db.select().from(fileSets).where(eq(fileSets.id, fileSetId));
      expect(set?.pageCount).toBeNull();
    }
    const [, pyramid] = outcomes;
    const [set] = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.id, pyramid?.state.fileSetId ?? ''));
    expect(set).toMatchObject({ width: 600, height: 400 });
    const workId = pyramid?.state.workId ?? '';
    await publish(workId);
    expect(
      (await getIiifManifestSource(t.db, workId))?.canvases.map((c) => [c.kind, c.id]),
    ).toEqual([['image', pyramid?.state.fileSetId]]);
  });

  it('fails the row with image-page-failed when a page never finishes', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([fileRow(`T4-${s}`, `TF4-${s}`)]), {
      [`TF4-${s}.tif`]: await multiPageTiff(40, 30, [RED, GREEN]),
    });
    h.failPages.add(2);
    try {
      const { outcomes, status } = await processBatch(h, batch.id);
      expect(status).toBe('completed_with_errors');
      expect(outcomes[0]?.failed).toBe(true);
    } finally {
      h.failPages.clear();
    }
    const rows = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(rows[0]?.errors).toEqual([
      {
        code: 'image-page-failed',
        message: '1 of 2 pages were pyramided; page 2 did not finish',
      },
    ]);
  });
});
