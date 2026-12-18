import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { passwordClaim, padHex, srpTimestamp } from './lib/cognito-srp.js';
import {
  approveRequest,
  loadCollections,
  loadMediaSources,
  loadSources,
  loadVideoQueries,
  loadVideoSources,
  MEDIA_TYPES,
  MEDIA_WORKS,
  prefixAccessions,
  sheetFiles,
  UI_BATCH_PREFIX,
  validateSheet,
  VIDEO_BATCHES,
  videoProblems,
  videoSetProblems,
} from './seed-demo.js';

/**
 * The demo fixtures (demo/) against the real sheet rules: the seed and the corrected live sheet
 * validate, the live sheet fails on exactly one row, and every file has a recorded source.
 */

const demo = join(import.meta.dirname, '..', 'demo');
const read = (path: string) => readFileSync(join(demo, path), 'utf8');

const validate = validateSheet;

describe('demo fixtures', () => {
  it('seed sheet: every row is valid and every file has a source', () => {
    const csv = read('seed/sheet.csv');
    const rows = validate(csv);
    expect(rows.filter((row) => row.errors.length > 0)).toEqual([]);
    const sources = loadSources();
    expect(sheetFiles(csv).filter((path) => sources[`seed/${path}`] === undefined)).toEqual([]);
  });

  it('collections name only works of the seed sheet', () => {
    const accessions = new Set(
      read('seed/sheet.csv')
        .split('\r\n')
        .slice(1)
        .map((line) => line.split(',')[0]),
    );
    for (const collection of loadCollections()) {
      expect(collection.works.filter((work) => !accessions.has(work))).toEqual([]);
    }
  });

  it('media sheet: video and audio with a caption file, every row valid, every file sourced', () => {
    const csv = read('media/sheet.csv');
    const rows = validateSheet(csv, MEDIA_TYPES);
    expect(rows.filter((row) => row.errors.length > 0)).toEqual([]);
    expect(rows.map((row) => row.data.work?.workType)).toEqual(['video', 'audio']);
    const sources = loadMediaSources();
    expect(sheetFiles(csv).filter((path) => sources[path] === undefined)).toEqual([]);
    expect(read('media/trrs-1147.en.vtt')).toMatch(/^WEBVTT\n/);
    for (const collection of loadCollections('media')) {
      expect(collection.works.every((work) => MEDIA_WORKS.test(work))).toBe(true);
    }
  });

  it('video: both batches valid, every film sourced with rights evidence, queries on its works', () => {
    expect(videoSetProblems()).toEqual([]);
    const works = (batch: string) =>
      validateSheet(read(`video/${batch}/sheet.csv`), MEDIA_TYPES).map((row) => [
        row.data.workAccessionNumber,
        row.data.work?.workType,
        row.data.work?.visibility,
      ]);
    expect(works('batch-a')).toEqual(
      ['VID-0001', 'VID-0002', 'VID-0003', 'VID-0004'].map((w) => [w, 'video', 'public']),
    );
    expect(works('batch-b')).toEqual([['VID-0005', 'video', 'public']]);
    // Batch A is transcribed; batch B, the silent film, is not.
    expect(Object.entries(VIDEO_BATCHES).map(([name, spec]) => [name, spec.transcribe])).toEqual([
      ['batch-a', true],
      ['batch-b', false],
    ]);
    const sources = loadVideoSources();
    for (const source of Object.values(sources)) {
      expect(source.download).toMatch(/^https:\/\//);
      expect(source.evidence.length).toBeGreaterThan(0);
    }
    // Only Smoke Jumpers (CU LUNA, 2.18 GB) is over Transcribe's 2 GB limit and ingested as a copy.
    expect(
      Object.entries(sources)
        .filter(([, source]) => source.accessCopy !== undefined)
        .map(([name, source]) => [name, source.bytes > (source.accessCopy?.maxBytes ?? 0)]),
    ).toEqual([['smoke-jumpers-1949.mp4', true]]);
    const [collection] = loadCollections('video');
    expect(collection?.title).toBe('Moving Images: Demo');
    expect(collection?.works).toEqual(['VID-0001', 'VID-0002', 'VID-0003', 'VID-0004', 'VID-0005']);
    // Report section 6.2: four queries for each talking film, two by record for the silent one.
    const queries = loadVideoQueries();
    expect(queries.filter((q) => q.at !== undefined).length).toBe(16);
    expect(queries.filter((q) => q.work === 'VID-0005').every((q) => q.at === undefined)).toBe(
      true,
    );
  });

  it('video: a file is checked by size, duration, an H.264 picture and a sound track', () => {
    const good = { bytes: 100, seconds: 600.4, video: ['h264'], audio: ['aac'] };
    expect(videoProblems(good, { bytes: 100, seconds: 600 })).toEqual([]);
    expect(videoProblems(good, { maxBytes: 101, seconds: 601.2 })).toEqual([]);
    expect(videoProblems({ ...good, bytes: 99 }, { bytes: 100, seconds: 600 })).toEqual([
      '99 bytes, not 100',
    ]);
    expect(videoProblems(good, { maxBytes: 100, seconds: 600 })).toEqual([
      '100 bytes, not under 100',
    ]);
    expect(videoProblems({ ...good, seconds: 590 }, { seconds: 600 })).toEqual([
      '590 s long, not 600 s',
    ]);
    expect(videoProblems({ ...good, seconds: Number.NaN }, { seconds: 600 })).toEqual([
      'NaN s long, not 600 s',
    ]);
    expect(videoProblems({ ...good, video: ['mpeg2video'], audio: [] }, { seconds: 600 })).toEqual([
      'video mpeg2video, not h264',
      'no audio track',
    ]);
  });

  it('live sheet fails on one row, its date; the fixed sheet is valid', () => {
    const failing = validate(read('live/sheet.csv')).filter((row) => row.errors.length > 0);
    expect(
      failing.map((row) => [row.row, row.errors.map((e) => `${e.code} ${e.column ?? ''}`)]),
    ).toEqual([[5, ['metadata-invalid originInfo.dateCreated']]]);
    expect(validate(read('live/sheet-fixed.csv')).filter((row) => row.errors.length > 0)).toEqual(
      [],
    );
    const sources = loadSources();
    expect(
      sheetFiles(read('live/sheet.csv')).filter((path) => sources[`live/${path}`] === undefined),
    ).toEqual([]);
  });

  it('ui batch: the seed sheet under prefixed accession numbers, still valid', () => {
    const seed = read('seed/sheet.csv');
    const csv = prefixAccessions(seed, UI_BATCH_PREFIX);
    const rows = validate(csv);
    expect(rows.filter((row) => row.errors.length > 0)).toEqual([]);
    const seeded = new Set(validate(seed).map((row) => row.data.workAccessionNumber));
    for (const row of rows) {
      expect(row.data.workAccessionNumber?.startsWith(UI_BATCH_PREFIX)).toBe(true);
      expect(row.data.fileAccessionNumber?.startsWith(UI_BATCH_PREFIX)).toBe(true);
      expect(seeded.has(row.data.workAccessionNumber)).toBe(false);
    }
    expect(rows.map((row) => row.data.work?.mods)).toEqual(
      validate(seed).map((row) => row.data.work?.mods),
    );
    expect(sheetFiles(csv)).toEqual(sheetFiles(seed));
  });
});

describe('Cognito SRP', () => {
  it('pads hex like a signed big-endian integer', () => {
    expect(padHex(0xabn)).toBe('00ab');
    expect(padHex(0x1abn)).toBe('01ab');
    expect(padHex(0x7fn)).toBe('7f');
  });

  it('formats the timestamp without padding the day', () => {
    expect(srpTimestamp(new Date(Date.UTC(2026, 9, 9, 8, 5, 3)))).toBe(
      'Fri Oct 9 08:05:03 UTC 2026',
    );
  });

  it('signs deterministically for fixed inputs', () => {
    const input = {
      userPoolId: 'us-east-1_abc',
      userIdForSrp: 'user',
      password: 'Password1!',
      a: 12345n,
      srpB: 'abcdef0123456789',
      salt: '0f',
      secretBlock: Buffer.from('secret').toString('base64'),
      timestamp: 'Fri Oct 9 08:05:03 UTC 2026',
    };
    const claim = passwordClaim(input);
    expect(claim).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(passwordClaim(input)).toBe(claim);
    expect(passwordClaim({ ...input, password: 'Password2!' })).not.toBe(claim);
  });
});

describe('approveRequest', () => {
  it('approves with no body unless transcription is asked for', () => {
    expect(approveRequest(3)).toEqual({ ifMatch: '"3"' });
    expect(approveRequest(3, false)).toEqual({ ifMatch: '"3"' });
    expect(approveRequest(4, true)).toEqual({
      ifMatch: '"4"',
      body: { processing: { transcribe: true } },
    });
  });
});
