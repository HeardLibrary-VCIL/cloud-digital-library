import { describe, expect, it } from 'vitest';
import {
  ACCESS_TYPES,
  DEFAULT_INGESTIBLE_WORK_TYPES,
  ingestibleWorkTypes,
  mediaKindOf,
  mimeRoleProblem,
} from '../src/media.js';
import type { SniffedType } from '../src/mime.js';

const content = (mime: string): SniffedType => ({ mime, source: 'content' });

describe('mimeRoleProblem', () => {
  it.each([
    [content('image/tiff'), 'A', 'image', false],
    [content('image/jpeg'), 'A', 'image', false],
    [content('image/png'), 'A', 'image', false],
    [content('image/webp'), 'A', 'image', false],
    [content('image/gif'), 'A', 'image', false],
    [content('image/avif'), 'A', 'image', false],
    [content('image/jp2'), 'A', 'image', false],
    [content('image/jpx'), 'A', 'image', false],
    [content('image/j2c'), 'A', 'image', false],
    [content('image/jpm'), 'A', 'image', true],
    [content('image/heic'), 'A', 'image', true],
    [content('image/x-adobe-dng'), 'A', 'image', true],
    [content('image/jp2'), 'A', 'document', true],
    [{ mime: 'image/tiff', source: 'extension' }, 'A', 'image', true],
    [content('application/pdf'), 'A', 'image', true],
    [content('video/mp4'), 'A', 'video', false],
    [content('video/quicktime'), 'A', 'video', false],
    [content('audio/wav'), 'A', 'video', true],
    [content('audio/wav'), 'A', 'audio', false],
    [content('audio/mpeg'), 'A', 'audio', false],
    [content('video/mp4'), 'A', 'audio', true],
    [content('application/pdf'), 'A', 'document', false],
    [{ mime: 'application/pdf', source: 'extension' }, 'A', 'document', true],
    [content('image/tiff'), 'A', 'document', true],
    [{ mime: 'application/octet-stream', source: 'default' }, 'P', 'image', false],
    [content('application/pdf'), 'P', 'image', false],
    [content('image/tiff'), 'P', 'video', false],
  ] as const)('%o as %s of a %s work: refused %s', (type, role, workType, refused) => {
    expect(mimeRoleProblem(type, role, workType) !== undefined).toBe(refused);
  });

  it('names what the work type takes and what the file is', () => {
    expect(mimeRoleProblem(content('image/x-icon'), 'A', 'image')).toBe(
      'an access (A) file of an image work must be TIFF, JPEG, PNG, WebP, GIF, AVIF or JPEG 2000, but its content is image/x-icon',
    );
    expect(mimeRoleProblem({ mime: 'application/pdf', source: 'extension' }, 'A', 'document')).toBe(
      'an access (A) file of a document work must be PDF, but its content is not recognised (application/pdf by extension)',
    );
  });

  it('names refused image formats and says what to do instead (S16h)', () => {
    const expected =
      'an access (A) file of an image work must be TIFF, JPEG, PNG, WebP, GIF, AVIF or JPEG 2000';
    expect(mimeRoleProblem(content('image/heic'), 'A', 'image')).toBe(
      `${expected}, but it is HEIC (image/heic): keep it as a preservation (P) file and add a JPEG or TIFF access copy`,
    );
    expect(mimeRoleProblem(content('image/x-nikon-nef'), 'A', 'image')).toBe(
      `${expected}, but it is Nikon NEF camera raw (image/x-nikon-nef): keep it as a preservation (P) file and add a TIFF or JPEG access copy`,
    );
    for (const raw of ['image/x-adobe-dng', 'image/x-canon-cr2', 'image/x-sony-arw']) {
      expect(mimeRoleProblem(content(raw), 'A', 'image')).toMatch(
        /camera raw .*: keep it as a preservation \(P\) file/,
      );
    }
    expect(mimeRoleProblem(content('image/jxl'), 'A', 'image')).toMatch(
      /it is JPEG XL \(image\/jxl\): it is not supported yet/,
    );
    expect(mimeRoleProblem(content('image/bmp'), 'A', 'image')).toMatch(/BMP .*convert it to PNG/);
    // SVG is text: its extension names it.
    expect(mimeRoleProblem({ mime: 'image/svg+xml', source: 'extension' }, 'A', 'image')).toMatch(
      /it is SVG \(image\/svg\+xml\): an SVG cannot be an access image/,
    );
    // As a preservation file, any of them is kept.
    expect(mimeRoleProblem(content('image/heic'), 'P', 'image')).toBeUndefined();
    expect(mimeRoleProblem(content('image/x-canon-cr3'), 'P', 'image')).toBeUndefined();
  });

  it('says which work type a misfiled access file belongs to', () => {
    expect(mimeRoleProblem(content('application/pdf'), 'A', 'image')).toBe(
      'an access (A) file of an image work must be TIFF, JPEG, PNG, WebP, GIF, AVIF or JPEG 2000, but its content is application/pdf, which is an access file of a document work: check the work type',
    );
    expect(mimeRoleProblem(content('image/jp2'), 'A', 'video')).toMatch(
      /which is an access file of an image work: check the work type$/,
    );
  });

  it('lists access types for every work type', () => {
    expect(Object.keys(ACCESS_TYPES).sort()).toEqual(['audio', 'document', 'image', 'video']);
  });
});

describe('mediaKindOf', () => {
  it.each([
    ['image/tiff', 'image'],
    ['image/heic', 'image'],
    ['video/MP2P', 'video'],
    ['audio/x-m4a', 'audio'],
    ['application/pdf', 'pdf'],
    ['text/vtt', 'other'],
    ['application/octet-stream', 'other'],
  ] as const)('%s is %s', (mime, kind) => {
    expect(mediaKindOf(mime)).toBe(kind);
  });
});

describe('ingestibleWorkTypes (CDL_INGESTIBLE_WORK_TYPES)', () => {
  it('is images only when unset or empty', () => {
    expect(DEFAULT_INGESTIBLE_WORK_TYPES).toEqual(['image']);
    expect(ingestibleWorkTypes(undefined)).toEqual(['image']);
    expect(ingestibleWorkTypes(' , ')).toEqual(['image']);
  });

  it('reads a comma-separated list in work-type order', () => {
    expect(ingestibleWorkTypes('document, image')).toEqual(['image', 'document']);
    expect(ingestibleWorkTypes('image,video,audio,document,video')).toEqual([
      'image',
      'audio',
      'video',
      'document',
    ]);
  });

  it('refuses a name that is not a work type', () => {
    expect(() => ingestibleWorkTypes('image,pdf')).toThrow(
      'CDL_INGESTIBLE_WORK_TYPES: pdf is not a work type (image, audio, video, document)',
    );
  });
});
