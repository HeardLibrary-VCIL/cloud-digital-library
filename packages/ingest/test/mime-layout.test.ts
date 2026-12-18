import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { batchFileKey, batchSheetKey, uploadPathProblem } from '../src/layout.js';
import { sniffMime, SNIFF_BYTES } from '../src/mime.js';
import { fixture } from './support.js';

describe('sniffMime', () => {
  it.each([
    ['tiny.tif', 'image/tiff'],
    ['tiny.jpg', 'image/jpeg'],
    ['tiny.png', 'image/png'],
    ['tiny.webp', 'image/webp'],
    ['tiny.gif', 'image/gif'],
    ['tiny.avif', 'image/avif'],
  ] as const)('recognises %s from its content, whatever its name', async (name, mime) => {
    const head = fixture(name).slice(0, SNIFF_BYTES);
    expect(await sniffMime(head, 'renamed.bin')).toEqual({ mime, source: 'content' });
  });

  it('recognises a TIFF whose directory lies beyond the sample (libtiff, libvips)', async () => {
    const tiff = await sharp({
      create: { width: 3000, height: 2000, channels: 3, background: '#808080' },
    })
      .tiff({ compression: 'deflate' })
      .toBuffer();
    expect(tiff.readUInt32LE(4)).toBeGreaterThan(SNIFF_BYTES);
    const head = new Uint8Array(tiff.subarray(0, SNIFF_BYTES));
    expect(await sniffMime(head, 'scan.bin')).toEqual({ mime: 'image/tiff', source: 'content' });
    const bigEndian = new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0xff, 0xff, 0xff, 0x00]);
    expect(await sniffMime(bigEndian, 'x')).toEqual({ mime: 'image/tiff', source: 'content' });
    const bigTiff = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]);
    expect(await sniffMime(bigTiff, 'x')).toEqual({ mime: 'image/tiff', source: 'content' });
  });

  it('falls back on the extension, then on application/octet-stream', async () => {
    const text = new TextEncoder().encode('just some words');
    expect(await sniffMime(text, 'notes/Readme.TXT')).toEqual({
      mime: 'text/plain',
      source: 'extension',
    });
    expect(await sniffMime(text, 'scan.tif')).toEqual({ mime: 'image/tiff', source: 'extension' });
    expect(await sniffMime(text, 'mystery')).toEqual({
      mime: 'application/octet-stream',
      source: 'default',
    });
  });
});

describe('upload layout', () => {
  it('keeps a batch in its own prefix', () => {
    expect(batchSheetKey('b1')).toBe('batches/b1/sheet.csv');
    expect(batchFileKey('b1', 'box 1/0001.tif')).toBe('batches/b1/files/box 1/0001.tif');
  });

  it.each(['a.tif', 'Box 1/Folder (2)/scan_0001-v2.TIFF', '0001', `${'a'.repeat(255)}/b`])(
    'accepts %s',
    (path) => {
      expect(uploadPathProblem(path)).toBeUndefined();
    },
  );

  it.each([
    ['', 'is empty'],
    ['/abs.tif', 'empty segment'],
    ['a//b.tif', 'empty segment'],
    ['dir/', 'empty segment'],
    ['../x.tif', 'unsafe segment'],
    ['./x.tif', 'unsafe segment'],
    ['.hidden', 'unsafe segment'],
    ['trailing.', 'unsafe segment'],
    ['trailing ', 'unsafe segment'],
    [' leading', 'unsafe segment'],
    ['café.tif', 'unsafe segment'],
    ['a?b.tif', 'unsafe segment'],
    ['a\\b.tif', 'unsafe segment'],
    ['a+b.tif', 'unsafe segment'],
    ['a'.repeat(256), 'longer than 255'],
    [`${'a/'.repeat(512)}a`, 'longer than 1024'],
  ])('refuses %j (%s)', (path, problem) => {
    expect(uploadPathProblem(path)).toContain(problem);
  });
});
