import { describe, expect, it } from 'vitest';
import {
  MASTER_PREFIX,
  MEDIA_PREFIX,
  PYRAMID_PREFIX,
  captionsKey,
  downloadKey,
  framesPrefix,
  hlsPrefix,
  isFileSetId,
  masterKey,
  mediaPrefix,
  pairtreePath,
  pyramidKey,
  TEXT_PREFIX,
  textKey,
  textPrefix,
} from '../src/pairtree.js';
import { pyramidMetadata } from '../src/pyramid-metadata.js';

const ID = '6bdd9d3a-6507-41f9-84b2-71d49713cf6f';

describe('pairtree resolver', () => {
  it('builds a four-level pairtree from the first eight hex digits', () => {
    expect(pairtreePath(ID)).toBe(`6b/dd/9d/3a/${ID}`);
  });

  it('maps a file set to its pyramid key in the derivatives bucket', () => {
    expect(PYRAMID_PREFIX).toBe('pyramids/');
    expect(pyramidKey(ID)).toBe(`pyramids/6b/dd/9d/3a/${ID}.tif`);
    // uuidv7 ids (what the database mints) and v1 ids (the validator image) work the same way.
    expect(pyramidKey('0199c4b2-7f3e-7a10-8c1d-2b3a4c5d6e7f')).toBe(
      'pyramids/01/99/c4/b2/0199c4b2-7f3e-7a10-8c1d-2b3a4c5d6e7f.tif',
    );
    expect(pyramidKey('67352ccc-d1b0-11e1-89ae-279075081939')).toBe(
      'pyramids/67/35/2c/cc/67352ccc-d1b0-11e1-89ae-279075081939.tif',
    );
  });

  it('maps a file set to its master key, keeping a plain extension of the upload', () => {
    expect(MASTER_PREFIX).toBe('masters/');
    expect(masterKey(ID, 'box 1/Scan 001.TIF')).toBe(`masters/6b/dd/9d/3a/${ID}.tif`);
    expect(masterKey(ID, 'letter.jpeg')).toBe(`masters/6b/dd/9d/3a/${ID}.jpeg`);
    expect(masterKey(ID, 'README')).toBe(`masters/6b/dd/9d/3a/${ID}`);
    expect(masterKey(ID, 'odd.ext-ension')).toBe(`masters/6b/dd/9d/3a/${ID}`);
    expect(masterKey(ID, 'archive.toolongext')).toBe(`masters/6b/dd/9d/3a/${ID}`);
    expect(() => masterKey('../x', 'a.tif')).toThrow(RangeError);
  });

  it('maps a file set to its media keys (S16, ADR 0032)', () => {
    const pt = `6b/dd/9d/3a/${ID}`;
    expect(MEDIA_PREFIX).toBe('media/');
    expect(mediaPrefix(ID)).toBe(`media/${pt}/`);
    expect(hlsPrefix(ID)).toBe(`media/${pt}/hls/`);
    expect(captionsKey(ID, 'en')).toBe(`media/${pt}/captions/en.vtt`);
    expect(captionsKey(ID, 'es-419')).toBe(`media/${pt}/captions/es-419.vtt`);
    expect(downloadKey(ID, 'COU-DI-1898/01', 'pdf')).toBe(`media/${pt}/COU-DI-1898_01.pdf`);
    expect(downloadKey(ID, '..', 'pdf')).toBe(`media/${pt}/_.pdf`);
    expect(framesPrefix(ID)).toBe(`work/${pt}/frames/`);
    expect(textKey(ID, 7)).toBe(`text/${pt}/p0007.json`);
    expect(textKey(ID, 7).startsWith(textPrefix(ID))).toBe(true);
    expect(textPrefix(ID).startsWith(TEXT_PREFIX)).toBe(true);
    for (const bad of [
      () => captionsKey(ID, '../en'),
      () => captionsKey(ID, ''),
      () => downloadKey(ID, '', 'pdf'),
      () => downloadKey(ID, 'a', 'PDF/x'),
      () => textKey(ID, 0),
      () => textKey(ID, 1.5),
      () => hlsPrefix('../x'),
    ]) {
      expect(bad).toThrow(RangeError);
    }
  });

  it.each([
    ['empty', ''],
    ['uppercase', ID.toUpperCase()],
    ['no hyphens', ID.replaceAll('-', '')],
    ['braces', `{${ID}}`],
    ['urn prefix', `urn:uuid:${ID}`],
    ['trailing newline', `${ID}\n`],
    ['path traversal', `../${ID}`],
    ['encoded slash', `6bdd9d3a%2F6507-41f9-84b2-71d49713cf6f`],
    ['key injection', `${ID}/../../masters/x`],
    ['too short', ID.slice(0, -1)],
    ['non-hex', ID.replace('6b', 'zz')],
  ])('rejects %s', (_label, id) => {
    expect(isFileSetId(id)).toBe(false);
    expect(() => pairtreePath(id)).toThrow(RangeError);
    expect(() => pyramidKey(id)).toThrow(RangeError);
  });
});

describe('pyramid metadata', () => {
  it('writes the iiif-* keys the resolver reads', () => {
    expect(pyramidMetadata({ width: 4000, height: 3000, pages: 5, tileSize: 256 })).toEqual({
      'iiif-width': '4000',
      'iiif-height': '3000',
      'iiif-pages': '5',
      'iiif-tilesize': '256',
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects a width of %s', (width) => {
    expect(() => pyramidMetadata({ width, height: 1, pages: 1, tileSize: 256 })).toThrow(
      /width must be a positive integer/,
    );
  });
});
