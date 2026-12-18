import { fileSets, listBatchRows } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { eq } from 'drizzle-orm';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sniffMime } from '../src/mime.js';
import {
  chooseReduction,
  decodeJpeg2000,
  isJpeg2000,
  Jpeg2000Error,
  readJpeg2000Header,
  reducedSize,
  type Jpeg2000Header,
} from '../src/process/jpeg2000/openjpeg.js';
import { jpeg2000 } from './image-fixtures.js';
import { approvedBatch, BUCKETS, harness, processBatch, type Harness } from './process-support.js';
import { csv, fileRow, fixture } from './support.js';

/** S16h (ADR 0037): JPEG 2000 access files decoded by OpenJPEG (WASM) and pyramided by sharp. */

const dir = mkdtempSync(join(tmpdir(), 'cdl-jpeg2000-test-'));
let files = 0;
/** `bytes` as a local file. */
function local(bytes: Uint8Array): string {
  const path = join(dir, `${(files += 1)}.jp2`);
  writeFileSync(path, bytes);
  return path;
}

const reader = (bytes: Uint8Array) => (offset: number, length: number) =>
  bytes.subarray(offset, offset + length);

/** The RGB of pixel (`x`, `y`) of interleaved 8-bit `data`. */
const pixel = (data: Uint8Array, width: number, channels: number, x: number, y: number) =>
  Array.from(data.subarray((y * width + x) * channels, (y * width + x + 1) * channels));

describe('JPEG 2000 headers', () => {
  it('tells JPEG 2000 files and codestreams from other images', async () => {
    expect(isJpeg2000(await jpeg2000({ width: 8, height: 8, levels: 2 }))).toBe(true);
    expect(isJpeg2000(await jpeg2000({ width: 8, height: 8, levels: 2, format: 'jpx' }))).toBe(
      true,
    );
    expect(isJpeg2000(await jpeg2000({ width: 8, height: 8, levels: 2, format: 'j2c' }))).toBe(
      true,
    );
    expect(isJpeg2000(fixture('tiny.tif'))).toBe(false);
    expect(isJpeg2000(fixture('tiny.png'))).toBe(false);
  });

  it('sniffs as image/jp2, image/jpx and image/j2c from the content', async () => {
    for (const [format, mime] of [
      ['jp2', 'image/jp2'],
      ['jpx', 'image/jpx'],
      ['j2c', 'image/j2c'],
    ] as const) {
      const bytes = await jpeg2000({ width: 16, height: 12, levels: 2, format });
      expect(await sniffMime(bytes.subarray(0, 4100), 'master.bin')).toEqual({
        mime,
        source: 'content',
      });
    }
  });

  it('reads the size, components, depth, levels and colour space', async () => {
    const jp2 = await jpeg2000({ width: 300, height: 200, levels: 5 });
    expect(readJpeg2000Header(reader(jp2), jp2.length)).toEqual({
      width: 300,
      height: 200,
      offsetX: 0,
      offsetY: 0,
      components: 3,
      bitDepth: 8,
      subsampled: false,
      levels: 5,
      colourSpace: 'srgb',
    });
    const gray = await jpeg2000({
      width: 33,
      height: 21,
      channels: 1,
      bits: 16,
      levels: 2,
      format: 'j2c',
    });
    expect(readJpeg2000Header(reader(gray), gray.length)).toMatchObject({
      width: 33,
      height: 21,
      components: 1,
      bitDepth: 16,
      levels: 2,
      colourSpace: null,
    });
  });

  it('refuses files that are not JPEG 2000 or whose boxes are cut short', async () => {
    const png = fixture('tiny.png');
    expect(() => readJpeg2000Header(reader(png), png.length)).toThrow(Jpeg2000Error);
    const jp2 = await jpeg2000({ width: 64, height: 48, levels: 3 });
    const cut = jp2.subarray(0, 60);
    expect(() => readJpeg2000Header(reader(cut), cut.length)).toThrow(/malformed|codestream/);
  });
});

describe('the resolution level to decode at', () => {
  const header = (width: number, height: number, levels: number): Jpeg2000Header => ({
    width,
    height,
    offsetX: 0,
    offsetY: 0,
    components: 3,
    bitDepth: 8,
    subsampled: false,
    levels,
    colourSpace: 'srgb',
  });
  const budget = { heapBudget: 1.25 * 2 ** 30, maxEdge: 15000 };

  it('is full resolution for an image that fits', () => {
    expect(chooseReduction(header(6000, 4000, 5), 20e6, budget)).toBe(0);
  });

  it('never decodes more than the level just above the pyramid edge', () => {
    // 40,000 px: one level down is 20,000 (≥ 15,000 and sharp reduces it), two is 10,000.
    expect(chooseReduction(header(40000, 1000, 6), 1e6, budget)).toBe(1);
  });

  it('goes down levels until the decoder heap fits', () => {
    // 20,000 x 15,000 RGB needs 4.5 GB at full resolution, 1.1 GB one level down.
    expect(chooseReduction(header(20000, 15000, 6), 100e6, budget)).toBe(1);
    expect(chooseReduction(header(20000, 15000, 6), 100e6, { ...budget, heapBudget: 1e9 })).toBe(2);
  });

  it('gives up when no level fits', () => {
    expect(chooseReduction(header(20000, 15000, 0), 100e6, budget)).toBeUndefined();
    expect(chooseReduction(header(6000, 4000, 5), 2e9, budget)).toBeUndefined();
  });

  it('sizes reduced levels on the reference grid, offsets included', () => {
    expect(reducedSize(header(300, 200, 5), 2)).toEqual({ width: 75, height: 50 });
    // Columns 1-3 of the grid: one sample at the next level (column 1), not ceil(3 / 2).
    expect(reducedSize({ ...header(3, 3, 2), offsetX: 1 }, 1)).toEqual({ width: 1, height: 2 });
  });
});

describe('decodeJpeg2000', () => {
  it('decodes an RGB JP2 at full resolution', async () => {
    const decoded = await decodeJpeg2000(local(await jpeg2000({ width: 300, height: 200 })), {
      maxEdge: 15000,
    });
    expect(decoded).toMatchObject({ width: 300, height: 200, channels: 3, reduction: 0 });
    expect(decoded.data).toHaveLength(300 * 200 * 3);
    // Red on the left half, blue on the right (lossless).
    expect(pixel(decoded.data, 300, 3, 10, 100)).toEqual([204, 26, 26]);
    expect(pixel(decoded.data, 300, 3, 290, 100)).toEqual([26, 26, 204]);
  });

  it('decodes a 16-bit gray codestream to 8 bits', async () => {
    const decoded = await decodeJpeg2000(
      local(
        await jpeg2000({
          width: 33,
          height: 21,
          channels: 1,
          bits: 16,
          levels: 2,
          format: 'j2c',
        }),
      ),
      { maxEdge: 15000 },
    );
    expect(decoded).toMatchObject({ width: 33, height: 21, channels: 1 });
    expect(decoded.data[0]).toBe(204);
    expect(decoded.data.at(-1)).toBe(25);
  });

  it('decodes a reduced level when the pyramid needs less', async () => {
    const decoded = await decodeJpeg2000(local(await jpeg2000({ width: 300, height: 200 })), {
      maxEdge: 60,
    });
    // 300 → 150 → 75 (≥ 60), not 38.
    expect(decoded).toMatchObject({ width: 75, height: 50, reduction: 2 });
  });

  it('decodes sYCC as sRGB (OpenJPEG converts it)', async () => {
    // Y, Cb, Cr of sRGB (200, 30, 30).
    const ycc = [0.299 * 200 + 0.587 * 30 + 0.114 * 30, 0, 0];
    ycc[1] = -0.168736 * 200 - 0.331264 * 30 + 0.5 * 30 + 128;
    ycc[2] = 0.5 * 200 - 0.418688 * 30 - 0.081312 * 30 + 128;
    const decoded = await decodeJpeg2000(
      local(
        await jpeg2000({
          width: 16,
          height: 16,
          levels: 2,
          colourSpace: 18,
          sample: (_x, _y, c) => (ycc[c] ?? 0) / 255,
        }),
      ),
      { maxEdge: 15000 },
    );
    const [r = 0, g = 0, b = 0] = pixel(decoded.data, 16, 3, 8, 8);
    expect(Math.abs(r - 200)).toBeLessThanOrEqual(2);
    expect(Math.abs(g - 30)).toBeLessThanOrEqual(2);
    expect(Math.abs(b - 30)).toBeLessThanOrEqual(2);
  });

  it('refuses an alpha channel, a corrupt codestream and a truncated file', async () => {
    const rgba = await jpeg2000({ width: 40, height: 30, channels: 4, levels: 3 });
    await expect(decodeJpeg2000(local(rgba), { maxEdge: 15000 })).rejects.toThrow(
      /4 components is not supported/,
    );
    const jp2 = await jpeg2000({ width: 64, height: 48, levels: 3 });
    const corrupt = new Uint8Array(jp2);
    corrupt.fill(7, 140, corrupt.length - 2);
    await expect(decodeJpeg2000(local(corrupt), { maxEdge: 15000 })).rejects.toThrow(Jpeg2000Error);
    await expect(decodeJpeg2000(local(jp2.subarray(0, 50)), { maxEdge: 15000 })).rejects.toThrow(
      Jpeg2000Error,
    );
  });
});

describe('JPEG 2000 access files', () => {
  let t: TestDatabase;
  let h: Harness;
  beforeAll(async () => {
    t = await createTestDatabase();
    h = harness(t.db);
  });
  afterAll(async () => {
    await t.close();
  });

  it('pyramids JP2, JPX and codestream masters of image works; a corrupt one fails its row', async () => {
    const jp2 = await jpeg2000({ width: 300, height: 200 });
    const corrupt = new Uint8Array(jp2);
    corrupt.fill(7, 140, corrupt.length - 2);
    const batch = await approvedBatch(
      h,
      csv([
        fileRow('J1', 'J1F', { filename: 'map.jp2' }),
        fileRow('J2', 'J2F', { filename: 'plate.jpx' }),
        fileRow('J3', 'J3F', { filename: 'scan.j2c' }),
        fileRow('J4', 'J4F', { filename: 'broken.jp2' }),
      ]),
      {
        'map.jp2': jp2,
        'plate.jpx': await jpeg2000({ width: 64, height: 48, format: 'jpx', levels: 3 }),
        'scan.j2c': await jpeg2000({
          width: 33,
          height: 21,
          channels: 1,
          bits: 16,
          levels: 2,
          format: 'j2c',
        }),
        'broken.jp2': corrupt,
      },
    );
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(outcomes.map((o) => [o.failed, o.ran.join(' ')])).toEqual([
      [false, 'mime digest exif master pyramid finalize'],
      [false, 'mime digest exif master pyramid finalize'],
      [false, 'mime digest exif master pyramid finalize'],
      [true, 'mime digest exif master pyramid'],
    ]);
    expect(status).toBe('completed_with_errors');
    const rows = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(rows[3]?.errors).toEqual([
      { code: 'image-unreadable', message: expect.stringMatching(/JPEG 2000|OpenJPEG/) as string },
    ]);

    for (const [at, mime, width, height, channels] of [
      [0, 'image/jp2', 300, 200, 3],
      [1, 'image/jpx', 64, 48, 3],
      [2, 'image/j2c', 33, 21, 1],
    ] as const) {
      const id = rows[at]?.fileSetId ?? '';
      const [set] = await t.db.select().from(fileSets).where(eq(fileSets.id, id));
      expect(set).toMatchObject({
        status: 'complete',
        mime,
        mediaKind: 'image',
        width,
        height,
        pageCount: null,
        pyramidKey: pyramidKey(id),
      });
      const pyramid = h.objects.get(`${BUCKETS.derivatives}/${pyramidKey(id)}`);
      expect(pyramid?.metadata).toMatchObject({
        'iiif-width': String(width),
        'iiif-height': String(height),
      });
      const meta = await sharp(pyramid?.body).metadata();
      expect(meta).toMatchObject({ format: 'tiff', width, height, channels });
    }
    // The map's tiles: red on the left, blue on the right (JPEG noise aside).
    const map = h.objects.get(`${BUCKETS.derivatives}/${pyramidKey(rows[0]?.fileSetId ?? '')}`);
    const { data } = await sharp(map?.body).raw().toBuffer({ resolveWithObject: true });
    const [r = 0, , b = 0] = pixel(data, 300, 3, 20, 100);
    expect(r).toBeGreaterThan(180);
    expect(b).toBeLessThan(60);
    const [r2 = 0, , b2 = 0] = pixel(data, 300, 3, 280, 100);
    expect(r2).toBeLessThan(60);
    expect(b2).toBeGreaterThan(180);
  });
});
