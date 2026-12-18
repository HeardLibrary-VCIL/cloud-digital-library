import {
  fileSets,
  ingestRows,
  listBatchRows,
  listFileSetSteps,
  works,
  type ProcessingItem,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { masterKey, pyramidKey } from '@cdl/iiif-image/pairtree';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { batchItemsKey } from '../src/layout.js';
import { issueFromCaught, PermanentError } from '../src/process/errors.js';
import { readExif } from '../src/process/exif.js';
import { handleBatch } from '../src/process/handlers.js';
import { memoryObjectStore, type MemoryObject } from '../src/process/objects.js';
import { digestStep, masterStep } from '../src/process/steps.js';
import {
  approvedBatch,
  BUCKETS,
  harness,
  processBatch,
  processFileSet,
  type Harness,
} from './process-support.js';
import { corruptTiff, csv, fileRow, fixture } from './support.js';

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
const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

/**
 * Five rows (the E2E sheet of the plan): W1 has a TIFF and a JPEG access file and a TIFF
 * preservation file, W2 a PNG, W3 a corrupt TIFF.
 */
function fiveRows(s: string) {
  return {
    sheet: csv([
      fileRow(`W1-${s}`, `F1-${s}`, { filename: 'w1/front.tif', label: 'Front' }),
      {
        ...fileRow(`W1-${s}`, `F2-${s}`, { filename: 'w1/back.jpg', label: 'Back' }),
        'titleInfo.title': '',
      },
      {
        ...fileRow(`W1-${s}`, `F3-${s}`, { filename: 'w1/master.tif', role: 'P' }),
        'titleInfo.title': '',
      },
      fileRow(`W2-${s}`, `F4-${s}`, { filename: 'w2.png' }),
      fileRow(`W3-${s}`, `F5-${s}`, { filename: 'w3.tif' }),
    ]),
    files: {
      'w1/front.tif': fixture('tiny.tif'),
      'w1/back.jpg': fixture('tiny.jpg'),
      'w1/master.tif': fixture('tiny.tif'),
      'w2.png': fixture('tiny.png'),
      'w3.tif': corruptTiff(),
    },
  };
}

describe('the IngestBatch functions on fixtures', () => {
  it('processes a 5-row batch: works, masters, pyramids, and one corrupt TIFF failed', async () => {
    const s = next();
    const { sheet, files } = fiveRows(s);
    const batch = await approvedBatch(h, sheet, files);
    const { start, outcomes, status } = await processBatch(h, batch.id);

    expect(start).toMatchObject({ process: true, items: 5, bucket: BUCKETS.artifacts });
    expect(start.itemsKey).toBe(batchItemsKey(batch.id));
    expect(outcomes.map((o) => [o.state.row, o.failed, o.ran.join(' ')])).toEqual([
      // A TIFF access file is split first (S16h): one page, so it keeps its pyramid step.
      [2, false, 'mime digest exif master pages pyramid finalize'],
      [3, false, 'mime digest exif master pyramid finalize'],
      [4, false, 'mime digest exif master finalize'],
      [5, false, 'mime digest exif master pyramid finalize'],
      [6, true, 'mime digest exif master pages pyramid'],
    ]);
    expect(status).toBe('completed_with_errors');

    const rows = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(rows.map((r) => r.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'failed',
    ]);
    expect(rows[4]?.errors).toEqual([
      {
        code: 'image-unreadable',
        message: expect.stringMatching(/^The image cannot be (read|decoded)/) as string,
      },
    ]);

    // The front TIFF: a verified master, a pyramid with IIIF metadata, digests and EXIF.
    const front = rows[0];
    const [set] = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.id, front?.fileSetId ?? ''));
    const tiff = files['w1/front.tif'];
    expect(set).toMatchObject({
      status: 'complete',
      role: 'A',
      rank: 1,
      label: 'Front',
      mime: 'image/tiff',
      size: tiff.byteLength,
      sha256: sha256(tiff),
      md5: createHash('md5').update(tiff).digest('hex'),
      masterKey: masterKey(front?.fileSetId ?? '', 'front.tif'),
      pyramidKey: pyramidKey(front?.fileSetId ?? ''),
      width: 16,
      height: 12,
      exif: expect.objectContaining({ ImageWidth: 16, ImageHeight: 12, Compression: 5 }) as object,
    });
    const master = h.objects.get(`${BUCKETS.masters}/${set?.masterKey ?? ''}`);
    expect(master?.body).toEqual(tiff);
    expect(master?.contentType).toBe('image/tiff');
    expect(master?.metadata).toMatchObject({
      'cdl-sha256': sha256(tiff),
      'cdl-batch': batch.id,
      'cdl-file-set': set?.id,
      'cdl-source': 'w1/front.tif',
    });
    const pyramid = h.objects.get(`${BUCKETS.derivatives}/${set?.pyramidKey ?? ''}`);
    expect(pyramid?.metadata).toEqual({
      'iiif-width': '16',
      'iiif-height': '12',
      'iiif-pages': '1',
      'iiif-tilesize': '256',
    });
    const decoded = await sharp(Buffer.from(pyramid?.body ?? new Uint8Array())).metadata();
    expect(decoded).toMatchObject({ format: 'tiff', width: 16, height: 12 });

    // The preservation file has a master but no pyramid; the work is represented by F1.
    const [preservation] = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.id, rows[2]?.fileSetId ?? ''));
    expect(preservation).toMatchObject({ status: 'complete', role: 'P', pyramidKey: null });
    const [w1] = await t.db
      .select()
      .from(works)
      .where(eq(works.id, front?.workId ?? ''));
    expect(w1).toMatchObject({ representativeFileSetId: set?.id, createdBy: 'curator' });
    const [w3] = await t.db
      .select()
      .from(works)
      .where(eq(works.id, rows[4]?.workId ?? ''));
    expect(w3).toBeDefined();
    const [failed] = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.id, rows[4]?.fileSetId ?? ''));
    expect(failed?.status).toBe('failed');
    expect(
      (await listFileSetSteps(t.db, failed?.id ?? '')).map((step) => [step.step, step.status]),
    ).toEqual([
      ['mime', 'succeeded'],
      ['digest', 'succeeded'],
      ['exif', 'succeeded'],
      ['master', 'succeeded'],
      ['pages', 'skipped'],
      ['pyramid', 'failed'],
    ]);
  });

  it('is idempotent: a restarted execution redoes nothing and a finished batch is left alone', async () => {
    const s = next();
    const sheet = csv([fileRow(`R1-${s}`, `R1F-${s}`), fileRow(`R2-${s}`, `R2F-${s}`)]);
    const batch = await approvedBatch(h, sheet, {
      [`R1F-${s}.tif`]: fixture('tiny.tif'),
      [`R2F-${s}.tif`]: fixture('tiny.tif'),
    });
    // The first execution dies after the first file set: start and one item, no finish.
    const deps = { db: t.db, store: h.store, artifactsBucket: BUCKETS.artifacts };
    const execution = 'arn:aws:states:us-east-1:123456789012:execution:cdl-dev-x-ingest-batch:';
    await handleBatch(deps, { action: 'start', batchId: batch.id, executionArn: `${execution}a` });
    const items = JSON.parse(
      new TextDecoder().decode(
        h.objects.get(`${BUCKETS.artifacts}/${batchItemsKey(batch.id)}`)?.body,
      ),
    ) as ProcessingItem[];
    const first = items[0];
    if (!first) throw new Error('no items');
    await processFileSet(h, first);
    // The step of the second file set that ran before the crash.
    const second = items[1];
    if (!second) throw new Error('one item only');
    const half = await processFileSet(h, { ...second });
    expect(half.failed).toBe(false);
    const copies = () =>
      [...h.objects.keys()].filter((key) => key.startsWith(BUCKETS.masters)).length;
    const copiesBefore = copies();

    // A second execution: no new works, nothing left to process, and the batch completes.
    const again = await processBatch(h, batch.id, 'b');
    expect(again.start).toMatchObject({ process: true, items: 0 });
    expect(again.status).toBe('completed');
    expect(copies()).toBe(copiesBefore);
    const rerun = await processFileSet(h, first);
    expect(rerun.failed).toBe(false);
    expect(
      (await listFileSetSteps(t.db, first.fileSetId)).map((step) => [step.step, step.attempts]),
    ).toEqual([
      ['mime', 1],
      ['digest', 1],
      ['exif', 1],
      ['master', 1],
      ['pages', 1],
      ['pyramid', 1],
      ['finalize', 1],
    ]);
    const rowWorks = await t.db
      .select({ workId: ingestRows.workId })
      .from(ingestRows)
      .where(eq(ingestRows.batchId, batch.id));
    expect(new Set(rowWorks.map((r) => r.workId)).size).toBe(2);

    // Starting a finished batch ends the execution without touching it.
    const late = await processBatch(h, batch.id, 'c');
    expect(late).toMatchObject({ start: { process: false, items: 0 }, status: 'completed' });
  });

  it('fails a file replaced after validation with file-changed', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([fileRow(`C1-${s}`, `C1F-${s}`)]), {
      [`C1F-${s}.tif`]: fixture('tiny.tif'),
    });
    const key = [...h.objects.keys()].find((k) => k.endsWith(`C1F-${s}.tif`)) ?? '';
    h.objects.set(key, { body: fixture('tiny.png'), etag: '"replaced"' });
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(outcomes[0]).toMatchObject({ failed: true, ran: ['mime'] });
    expect(status).toBe('completed_with_errors');
    const [row] = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(row?.errors).toEqual([
      {
        code: 'file-changed',
        message: expect.stringContaining('was replaced after the batch was validated') as string,
      },
    ]);
  });

  it('makes pyramids of WebP, GIF and AVIF access files and records every kind', async () => {
    const s = next();
    const formats = ['webp', 'gif', 'avif'] as const;
    const batch = await approvedBatch(
      h,
      csv([
        ...formats.map((format, index) => ({
          ...fileRow(`N1-${s}`, `N1F${index}-${s}`, { filename: `n.${format}` }),
          ...(index > 0 ? { 'titleInfo.title': '' } : {}),
        })),
        {
          ...fileRow(`N1-${s}`, `N1P-${s}`, { filename: 'notes.txt', role: 'P' }),
          'titleInfo.title': '',
        },
      ]),
      {
        ...Object.fromEntries(formats.map((format) => [`n.${format}`, fixture(`tiny.${format}`)])),
        'notes.txt': new TextEncoder().encode('Scanned at 600 dpi.'),
      },
    );
    const { outcomes, status } = await processBatch(h, batch.id);
    expect(status).toBe('completed');
    expect(outcomes.map((o) => o.ran.includes('pyramid'))).toEqual([true, true, true, false]);
    const [work] = await t.db
      .select()
      .from(works)
      .where(eq(works.accessionNumber, `N1-${s}`));
    const rows = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.workId, work?.id ?? ''))
      .orderBy(fileSets.role, fileSets.rank);
    expect(rows.map((r) => [r.role, r.mime, r.mediaKind, r.width, r.height])).toEqual([
      ['A', 'image/webp', 'image', 16, 12],
      ['A', 'image/gif', 'image', 16, 12],
      ['A', 'image/avif', 'image', 16, 12],
      ['P', 'text/plain', 'other', null, null],
    ]);
    for (const row of rows.slice(0, 3)) {
      const pyramid = h.objects.get(`${BUCKETS.derivatives}/${pyramidKey(row.id)}`);
      expect((await sharp(pyramid?.body).metadata()).format).toBe('tiff');
    }
  });

  it('fails images above the pixel limit with image-too-large', async () => {
    const s = next();
    const batch = await approvedBatch(h, csv([fileRow(`L1-${s}`, `L1F-${s}`)]), {
      [`L1F-${s}.tif`]: fixture('tiny.tif'),
    });
    h.maxInputPixels = 100;
    try {
      const { outcomes } = await processBatch(h, batch.id);
      expect(outcomes[0]?.failed).toBe(true);
    } finally {
      h.maxInputPixels = 400_000_000;
    }
    const [row] = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(row?.errors[0]).toMatchObject({
      code: 'image-too-large',
      message: expect.stringContaining('16 x 12 px') as string,
    });
  });

  it('stores EXIF strings with a NUL inside them, without the NUL', async () => {
    // A Met NIKON JPEG (load test, MET-58832): Make is 'NIKON', a NUL, then padding. exifr
    // strips only trailing NULs before trimming, so the value kept a NUL that jsonb rejects.
    const s = next();
    const batch = await approvedBatch(
      h,
      csv([fileRow(`N1-${s}`, `N1F-${s}`, { filename: `N1F-${s}.jpg` })]),
      {
        [`N1F-${s}.jpg`]: await jpegWithMake('NIKON\0   '),
      },
    );
    const { outcomes, status } = await processBatch(h, batch.id);
    const [row] = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(row?.errors).toEqual([]);
    expect(outcomes[0]?.failed).toBe(false);
    expect(status).toBe('completed');
    const [set] = await t.db
      .select()
      .from(fileSets)
      .where(eq(fileSets.id, row?.fileSetId ?? ''));
    expect(set).toMatchObject({ status: 'complete', exif: { Make: 'NIKON', Model: 'E995' } });
  });
});

describe('steps', () => {
  const objects = new Map<string, MemoryObject>();
  const store = memoryObjectStore(objects);
  const item = {
    batchId: '0199c4b2-7f3e-7a10-8c1d-2b3a4c5d6e7f',
    row: 2,
    workId: '0199c4b2-7f3e-7a10-8c1d-000000000001',
    fileSetId: '0199c4b2-7f3e-7a10-8c1d-000000000002',
    role: 'A',
    workType: 'image',
    key: 'batches/0199c4b2-7f3e-7a10-8c1d-2b3a4c5d6e7f/files/a b/scan.TIF',
    etag: '',
    size: 0,
    mime: 'image/tiff',
    actor: 'curator',
  } satisfies ProcessingItem;

  it('digests in one streaming pass and checks the validated size', async () => {
    const body = fixture('tiny.tif');
    const { etag } = store.put('in', 'a.tif', body);
    const upload = { bucket: 'in', key: 'a.tif', etag };
    expect(await digestStep(store, upload, body.byteLength)).toEqual({
      sha256: sha256(body),
      md5: createHash('md5').update(body).digest('hex'),
      size: body.byteLength,
    });
    await expect(digestStep(store, upload, body.byteLength + 1)).rejects.toMatchObject({
      name: 'PermanentError',
      code: 'size-mismatch',
    });
  });

  it('copies the master to its pairtree key and verifies the copy checksum', async () => {
    const body = fixture('tiny.tif');
    const { etag } = store.put('in', item.key, body);
    const upload = { bucket: 'in', key: item.key, etag };
    const digest = { sha256: sha256(body), md5: 'f'.repeat(32), size: body.byteLength };
    const result = await masterStep(store, upload, item, {
      mime: 'image/tiff',
      digest,
      mastersBucket: 'masters',
    });
    expect(result.key).toBe(masterKey(item.fileSetId, 'scan.TIF'));
    expect(objects.get(`masters/${result.key}`)?.metadata).toMatchObject({
      'cdl-source': 'a%20b/scan.TIF',
    });
    await expect(
      masterStep(store, upload, item, {
        mime: 'image/tiff',
        digest: { ...digest, sha256: '0'.repeat(64) },
        mastersBucket: 'masters',
      }),
    ).rejects.toMatchObject({ code: 'checksum-mismatch' });
  });

  it('reads EXIF from a TIFF whose directory sits after 200 KiB of image data in a few reads', async () => {
    const tiff = tiffWithTrailingDirectory(200 * 1024, { Make: 'ScanCo', Artist: 'A. Cataloger' });
    const { etag } = store.put('in', 'late.tif', tiff);
    let reads = 0;
    const counting = {
      ...store,
      readRange: (...args: Parameters<typeof store.readRange>) => {
        reads += 1;
        return store.readRange(...args);
      },
    };
    const { exif } = await readExif(counting, { bucket: 'in', key: 'late.tif', etag });
    expect(exif).toMatchObject({
      ImageWidth: 8,
      ImageHeight: 4,
      Make: 'ScanCo',
      Artist: 'A. Cataloger',
    });
    expect(reads).toBeLessThanOrEqual(4);
  });

  it('records unreadable EXIF as none but still fails on a replaced file', async () => {
    const { etag } = store.put('in', 'notes.txt', new TextEncoder().encode('hello'));
    const warnings: string[] = [];
    expect(
      await readExif(store, { bucket: 'in', key: 'notes.txt', etag }, (m) => warnings.push(m)),
    ).toEqual({ exif: null });
    expect(warnings).toHaveLength(1);
    await expect(
      readExif(store, { bucket: 'in', key: 'notes.txt', etag: '"other"' }),
    ).rejects.toMatchObject({ code: 'file-changed' });
  });
});

describe('issueFromCaught', () => {
  const lambdaError = (name: string, message: string) => ({
    Error: name,
    Cause: JSON.stringify({ errorType: name, errorMessage: message, trace: [] }),
  });

  it('keeps the code of permanent errors', () => {
    const error = new PermanentError('image-unreadable', 'Input file has corrupt header');
    expect(issueFromCaught(lambdaError(error.name, error.message), 'pyramid')).toEqual({
      code: 'image-unreadable',
      message: 'Input file has corrupt header',
    });
  });

  it('reports anything else as step-failed with the step and error', () => {
    expect(issueFromCaught(lambdaError('Error', 'socket hang up'), 'digest')).toEqual({
      code: 'step-failed',
      message: 'The digest step failed: Error: socket hang up',
    });
    expect(
      issueFromCaught({ Error: 'States.Timeout', Cause: 'Task timed out after 900 seconds' }),
    ).toEqual({ code: 'step-failed', message: 'States.Timeout: Task timed out after 900 seconds' });
    // A code-looking prefix counts only on a PermanentError.
    expect(issueFromCaught(lambdaError('Error', 'file-changed: nope')).code).toBe('step-failed');
  });
});

/** A little-endian TIFF: `padding` bytes of "image data", then IFD0 with a few tags. */
function tiffWithTrailingDirectory(padding: number, strings: Record<'Make' | 'Artist', string>) {
  const text = Object.fromEntries(
    Object.entries(strings).map(([k, v]) => [k, new TextEncoder().encode(`${v}\0`)]),
  );
  const entries: [number, number, number, number | Uint8Array][] = [
    [0x0100, 3, 1, 8], // ImageWidth, SHORT
    [0x0101, 3, 1, 4], // ImageHeight
    [0x010f, 2, text['Make']?.length ?? 0, text['Make'] ?? new Uint8Array()],
    [0x013b, 2, text['Artist']?.length ?? 0, text['Artist'] ?? new Uint8Array()],
  ];
  const ifdOffset = 8 + padding;
  const ifdSize = 2 + entries.length * 12 + 4;
  let dataOffset = ifdOffset + ifdSize;
  const extra: Uint8Array[] = [];
  const out = new Uint8Array(dataOffset + 256);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 0x2a, 0x00]);
  view.setUint32(4, ifdOffset, true);
  view.setUint16(ifdOffset, entries.length, true);
  entries.forEach(([tag, type, count, value], index) => {
    const at = ifdOffset + 2 + index * 12;
    view.setUint16(at, tag, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    if (typeof value === 'number') {
      view.setUint16(at + 8, value, true);
    } else if (value.length <= 4) {
      out.set(value, at + 8);
    } else {
      view.setUint32(at + 8, dataOffset, true);
      out.set(value, dataOffset);
      extra.push(value);
      dataOffset += value.length;
    }
  });
  return out.slice(0, dataOffset);
}

/** A real JPEG whose EXIF Make is `make`, which may hold NULs (libvips stops at the first). */
async function jpegWithMake(make: string): Promise<Uint8Array> {
  const placeholder = 'X'.repeat(make.length);
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } })
    .jpeg()
    .withExif({ IFD0: { Make: placeholder, Model: 'E995' } })
    .toBuffer();
  const at = jpeg.indexOf(placeholder);
  if (at < 0) throw new Error('Make not found in the JPEG');
  jpeg.write(make, at, 'latin1');
  return new Uint8Array(jpeg);
}
