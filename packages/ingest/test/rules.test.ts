import type { ValidatedRow } from '@cdl/db';
import { describe, expect, it } from 'vitest';
import { RULES, validateRows, WARNINGS, type ValidationFacts } from '../src/rules.js';
import { readIngestSheet } from '../src/sheet.js';
import { csv, factsFor, fileRow, type SheetRowInput } from './support.js';

function run(rows: readonly SheetRowInput[], facts?: ValidationFacts): ValidatedRow[] {
  const sheet = readIngestSheet(csv(rows));
  if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
  const paths = rows.map((row) => row['filename'] ?? '').filter((path) => path !== '');
  return validateRows(sheet.rows, facts ?? factsFor(paths));
}

/** Every issue as `row code column`. */
function issues(rows: ValidatedRow[]): string[] {
  return rows.flatMap((row) =>
    row.errors.map((issue) => `${issue.row} ${issue.code} ${issue.column ?? '-'}`),
  );
}

const W1 = fileRow('W1', 'W1-1');
const W1b = (extra: SheetRowInput = {}) => ({
  work_accession_number: 'W1',
  file_accession_number: 'W1-2',
  filename: 'W1-2.tif',
  role: 'P',
  ...extra,
});

interface Case {
  readonly rows: readonly SheetRowInput[];
  readonly facts?: ValidationFacts;
  /** Issues expected, as `row code column`. */
  readonly expected: readonly string[];
}

/**
 * The rule table: for each rule, sheets that break it, with the issues they must produce.
 * Rows are numbered as in a spreadsheet (header = 1).
 */
const CASES: Record<string, Readonly<Record<string, Case>>> = {
  required: {
    'every required cell empty': {
      rows: [
        { ...W1, work_accession_number: '', file_accession_number: '', filename: '', role: '' },
      ],
      expected: [
        '2 required work_accession_number',
        '2 required file_accession_number',
        '2 required filename',
        '2 required role',
      ],
    },
  },
  'invalid-value': {
    'a lowercase role': {
      rows: [{ ...W1, role: 'a' }],
      expected: ['2 invalid-value role', '2 work-without-access-file role'],
    },
    'a multi-line accession number': {
      rows: [{ ...W1, file_accession_number: 'W1\n1' }],
      expected: ['2 invalid-value file_accession_number'],
    },
    'an over-long label': {
      rows: [{ ...W1, label: 'x'.repeat(501) }],
      expected: ['2 invalid-value label'],
    },
    'unknown work vocabulary values': {
      rows: [{ ...W1, work_type: 'Image', visibility: 'secret', behavior: 'scrolling' }],
      expected: [
        '2 invalid-value work_type',
        '2 invalid-value visibility',
        '2 invalid-value behavior',
      ],
    },
  },
  'work-columns-repeated': {
    'a second row that describes the work again': {
      rows: [W1, W1b({ 'titleInfo.title': 'Again', visibility: 'public' })],
      expected: ['3 work-columns-repeated titleInfo.title', '3 work-columns-repeated visibility'],
    },
  },
  'metadata-invalid': {
    'a first row without a title': {
      rows: [{ ...W1, 'titleInfo.title': '' }, fileRow('W2', 'W2-1')],
      expected: ['2 metadata-invalid titleInfo'],
    },
    'an invalid EDTF date and a bad relator code': {
      rows: [
        {
          ...W1,
          'originInfo.dateCreated': 'last tuesday',
          'name.namePart': 'Doe, Jane',
          'name.role': 'photographer',
        },
      ],
      expected: ['2 metadata-invalid name.role', '2 metadata-invalid originInfo.dateCreated'],
    },
  },
  'work-type-unsupported': {
    'a video work': {
      rows: [{ ...W1, work_type: 'video' }],
      expected: ['2 work-type-unsupported work_type'],
    },
    'a video work where the stage ingests images and documents': {
      rows: [{ ...W1, work_type: 'video' }],
      facts: factsFor(['W1-1.tif'], { ingestibleWorkTypes: ['image', 'document'] }),
      expected: ['2 work-type-unsupported work_type'],
    },
  },
  'work-exists': {
    'a work accession number in use': {
      rows: [W1, W1b()],
      facts: factsFor(['W1-1.tif', 'W1-2.tif'], { conflicts: { existingWorks: new Set(['W1']) } }),
      expected: ['2 work-exists work_accession_number'],
    },
  },
  'work-reserved': {
    'a work another approved batch creates': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], { conflicts: { reservedWorks: new Set(['W1']) } }),
      expected: ['2 work-reserved work_accession_number'],
    },
  },
  'work-without-access-file': {
    'a work of preservation files only': {
      rows: [{ ...W1, role: 'P' }, W1b()],
      expected: ['2 work-without-access-file role'],
    },
  },
  'file-accession-duplicate': {
    'two rows with one file accession number': {
      rows: [W1, W1b({ file_accession_number: 'W1-1' })],
      expected: ['3 file-accession-duplicate file_accession_number'],
    },
  },
  'file-accession-exists': {
    'a file accession number in use': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], { conflicts: { existingFileSets: new Set(['W1-1']) } }),
      expected: ['2 file-accession-exists file_accession_number'],
    },
  },
  'file-accession-reserved': {
    'a file set another approved batch creates': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], { conflicts: { reservedFileSets: new Set(['W1-1']) } }),
      expected: ['2 file-accession-reserved file_accession_number'],
    },
  },
  'path-invalid': {
    'a path escaping the batch': {
      rows: [{ ...W1, filename: '../other/x.tif' }],
      expected: ['2 path-invalid filename'],
    },
    'unsafe characters': {
      rows: [{ ...W1, filename: 'box 1/café?.tif' }],
      expected: ['2 path-invalid filename'],
    },
  },
  'file-duplicate': {
    'two rows with one file': {
      rows: [W1, W1b({ filename: 'W1-1.tif' })],
      expected: ['3 file-duplicate filename'],
    },
  },
  'file-missing': {
    'a file that was not uploaded': {
      rows: [W1],
      facts: factsFor([]),
      expected: ['2 file-missing filename'],
    },
    'a file uploaded with another case': {
      rows: [W1],
      facts: factsFor(['w1-1.TIF']),
      expected: ['2 file-missing filename'],
    },
  },
  'file-empty': {
    'a zero-byte upload': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], { sizes: { 'W1-1.tif': 0 } }),
      expected: ['2 file-empty filename'],
    },
  },
  'captions-not-allowed': {
    'captions on an image': {
      rows: [{ ...W1, captions: 'w1.vtt' }],
      facts: factsFor(['W1-1.tif', 'w1.vtt']),
      expected: ['2 captions-not-allowed captions'],
    },
    'captions on a preservation file of a video work': {
      rows: [
        { ...W1, work_type: 'video', filename: 'w1.mp4' },
        { ...W1b({ filename: 'w1.mov' }), captions: 'w1.vtt' },
      ],
      facts: factsFor(['w1.mp4', 'w1.mov', 'w1.vtt'], {
        types: { 'w1.mp4': { mime: 'video/mp4', source: 'content' } },
        ingestibleWorkTypes: ['video'],
      }),
      expected: ['3 captions-not-allowed captions'],
    },
    'a language without captions': {
      rows: [{ ...W1, captions_language: 'en' }],
      expected: ['2 captions-not-allowed captions_language'],
    },
  },
  'captions-invalid': {
    'a caption file that was not uploaded, and a bad language tag': {
      rows: [
        {
          ...W1,
          work_type: 'audio',
          filename: 'w1.wav',
          captions: 'w1.vtt',
          captions_language: 'english!',
        },
      ],
      facts: factsFor(['w1.wav'], {
        types: { 'w1.wav': { mime: 'audio/wav', source: 'content' } },
        ingestibleWorkTypes: ['audio'],
      }),
      expected: ['2 captions-invalid captions_language', '2 captions-invalid captions'],
    },
    'a caption file that is not WebVTT': {
      rows: [{ ...W1, work_type: 'video', filename: 'w1.mp4', captions: 'w1.srt' }],
      facts: factsFor(['w1.mp4', 'w1.srt'], {
        types: { 'w1.mp4': { mime: 'video/mp4', source: 'content' } },
        webvtt: { 'w1.srt': false },
        ingestibleWorkTypes: ['video'],
      }),
      expected: ['2 captions-invalid captions'],
    },
    'an empty caption file': {
      rows: [{ ...W1, work_type: 'video', filename: 'w1.mp4', captions: 'w1.vtt' }],
      facts: factsFor(['w1.mp4', 'w1.vtt'], {
        types: { 'w1.mp4': { mime: 'video/mp4', source: 'content' } },
        sizes: { 'w1.vtt': 0 },
        ingestibleWorkTypes: ['video'],
      }),
      expected: ['2 captions-invalid captions'],
    },
  },
  'mime-not-allowed': {
    'a PDF as the access file of an image work': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], {
        types: { 'W1-1.tif': { mime: 'application/pdf', source: 'content' } },
      }),
      expected: ['2 mime-not-allowed filename'],
    },
    'a TIFF as the access file of a document work': {
      rows: [{ ...W1, work_type: 'document' }],
      facts: factsFor(['W1-1.tif'], { ingestibleWorkTypes: ['image', 'document'] }),
      expected: ['2 mime-not-allowed filename'],
    },
    'an access file that is a TIFF by extension only': {
      rows: [W1],
      facts: factsFor(['W1-1.tif'], {
        types: { 'W1-1.tif': { mime: 'image/tiff', source: 'extension' } },
      }),
      expected: ['2 mime-not-allowed filename'],
    },
  },
};

describe('the rule table', () => {
  it('has cases for every rule, and no cases for unknown rules', () => {
    expect(Object.keys(CASES).sort()).toEqual(RULES.map((rule) => rule.code).sort());
    expect(new Set(RULES.map((rule) => rule.code)).size).toBe(RULES.length);
  });

  describe.each(Object.entries(CASES))('%s', (_code, cases) => {
    it.each(Object.entries(cases))('fires for %s', (_name, { rows, facts, expected }) => {
      expect(issues(run(rows, facts))).toEqual(expected);
    });
  });
});

describe('validateRows', () => {
  const good = [
    fileRow('W1', 'W1-1', {
      label: 'Front',
      visibility: 'public',
      behavior: 'paged',
      'originInfo.dateCreated': '1898~',
      'subject.kind': 'topic',
      'subject.value': 'Mountains',
    }),
    W1b({ label: 'Back' }),
    fileRow('W2', 'W2-1'),
  ];

  it('passes a good sheet and derives what processing needs', () => {
    const rows = run(good);
    expect(issues(rows)).toEqual([]);
    expect(rows.map((row) => row.status)).toEqual(['valid', 'valid', 'valid']);
    expect(rows[0]?.data).toEqual({
      cells: expect.objectContaining({
        label: 'Front',
        'titleInfo.title': 'Title of W1',
      }) as object,
      workAccessionNumber: 'W1',
      fileAccessionNumber: 'W1-1',
      filename: 'W1-1.tif',
      role: 'A',
      label: 'Front',
      workRow: 2,
      work: {
        workType: 'image',
        visibility: 'public',
        behavior: 'paged',
        mods: {
          titleInfo: [{ title: 'Title of W1' }],
          originInfo: { dateCreated: '1898~' },
          subject: [{ kind: 'topic', value: 'Mountains' }],
        },
      },
      file: { key: 'batches/b/files/W1-1.tif', size: 100, etag: '"e"', mime: 'image/tiff' },
    });
    // The second file of W1 points at the row that describes its work.
    expect(rows[1]?.data).toMatchObject({ workRow: 2, role: 'P', label: 'Back' });
    expect(rows[1]?.data.work).toBeUndefined();
    expect(rows[2]?.data.work).toEqual({
      workType: 'image',
      visibility: 'private',
      behavior: null,
      mods: { titleInfo: [{ title: 'Title of W2' }] },
    });
  });

  it('groups rows by work wherever they are in the sheet', () => {
    const rows = run([good[0] as SheetRowInput, good[2] as SheetRowInput, W1b()]);
    expect(issues(rows)).toEqual([]);
    expect(rows[2]?.data.workRow).toBe(2);
  });

  it('accepts preservation files of any type', () => {
    const rows = run(
      [W1, W1b()],
      factsFor(['W1-1.tif', 'W1-2.tif'], {
        types: { 'W1-2.tif': { mime: 'application/octet-stream', source: 'default' } },
      }),
    );
    expect(issues(rows)).toEqual([]);
  });

  it('accepts a PDF document, and WebP, GIF and AVIF images, where the stage ingests them', () => {
    const rows = run(
      [
        fileRow('W1', 'W1-1', { work_type: 'document', filename: 'diary.pdf' }),
        fileRow('W2', 'W2-1', { filename: 'a.webp' }),
        {
          work_accession_number: 'W2',
          file_accession_number: 'W2-2',
          filename: 'b.gif',
          role: 'A',
        },
        {
          work_accession_number: 'W2',
          file_accession_number: 'W2-3',
          filename: 'c.avif',
          role: 'A',
        },
      ],
      factsFor(['diary.pdf', 'a.webp', 'b.gif', 'c.avif'], {
        types: {
          'diary.pdf': { mime: 'application/pdf', source: 'content' },
          'a.webp': { mime: 'image/webp', source: 'content' },
          'b.gif': { mime: 'image/gif', source: 'content' },
          'c.avif': { mime: 'image/avif', source: 'content' },
        },
        ingestibleWorkTypes: ['image', 'document'],
      }),
    );
    expect(issues(rows)).toEqual([]);
  });

  it('accepts video and audio with caption files, and records the caption upload', () => {
    const rows = run(
      [
        fileRow('W1', 'W1-1', { work_type: 'video', filename: 'film.mp4', captions: 'film.vtt' }),
        {
          ...fileRow('W2', 'W2-1', { work_type: 'audio', filename: 'talk.wav' }),
          captions: 'talk.vtt',
          captions_language: 'es-419',
        },
      ],
      factsFor(['film.mp4', 'film.vtt', 'talk.wav', 'talk.vtt'], {
        types: {
          'film.mp4': { mime: 'video/mp4', source: 'content' },
          'talk.wav': { mime: 'audio/wav', source: 'content' },
        },
        ingestibleWorkTypes: ['image', 'video', 'audio'],
      }),
    );
    expect(issues(rows)).toEqual([]);
    expect(rows.map((row) => row.data.captions)).toEqual([
      { key: 'batches/b/files/film.vtt', size: 100, etag: '"e"', language: 'en' },
      { key: 'batches/b/files/talk.vtt', size: 100, etag: '"e"', language: 'es-419' },
    ]);
  });

  it('reports every problem of a row, in rule order, and keeps its cells', () => {
    const rows = run(
      [{ ...W1, role: 'X', filename: 'nope.tif', 'titleInfo.title': '' }],
      factsFor([]),
    );
    expect(rows[0]?.status).toBe('invalid');
    expect(rows[0]?.errors.map((issue) => issue.code)).toEqual([
      'invalid-value',
      'metadata-invalid',
      'work-without-access-file',
      'file-missing',
    ]);
    expect(rows[0]?.data).toMatchObject({ cells: { role: 'X', filename: 'nope.tif' } });
    expect(rows[0]?.data.role).toBeUndefined();
    expect(rows[0]?.data.work).toBeUndefined();
  });

  it('names the work type with its article in caption messages', () => {
    const [image] = run([{ ...W1, captions: 'w1.vtt' }], factsFor(['W1-1.tif', 'w1.vtt']));
    expect(image?.errors[0]?.message).toBe(
      'only access (A) files of video and audio works have caption files, not a file of an image work',
    );
  });
});

describe('did-you-mean (ADR 0056)', () => {
  const messages = (rows: ValidatedRow[]) =>
    rows.flatMap((row) => row.errors.map((issue) => `${issue.column ?? '-'}: ${issue.message}`));

  it('suggests the role and the work vocabulary value meant', () => {
    const [row] = run([{ ...W1, role: 'a', work_type: 'Image', visibility: 'Public' }]);
    expect(messages(row !== undefined ? [row] : [])).toEqual(
      expect.arrayContaining([
        'role: must be A (access copy, shown to users) or P (preservation copy, kept only); did you mean "A"?',
        expect.stringMatching(/^work_type: must be one of .*; did you mean "image"\?$/),
        expect.stringMatching(/^visibility: must be one of .*; did you mean "public"\?$/),
      ]),
    );
  });

  it('suggests the relator code of a role term, from the coded terms', () => {
    const [row] = run([
      { ...W1, 'name.namePart': 'Jackson, William Henry', 'name.role': 'Photographer' },
    ]);
    expect(messages(row !== undefined ? [row] : []).join('\n')).toMatch(
      /^name\.role: .*; did you mean "pht"\?$/,
    );
  });
});

describe('warnings (ADR 0056)', () => {
  it('lists the warnings', () => {
    expect(WARNINGS.map((rule) => rule.code)).toEqual(['free-text-split']);
  });

  it('warns, without refusing, when "|" splits an abstract or a note', () => {
    const rows = run([
      fileRow('W1', 'W1-1', {
        abstract: 'Yellowstone | Grand Teton',
        'note.value': 'one|two|three',
        'physicalDescription.note': 'a | b',
      }),
      W1b(),
    ]);
    expect(rows.map((row) => row.status)).toEqual(['valid', 'valid']);
    expect(rows[0]?.data.warnings).toEqual([
      {
        code: 'free-text-split',
        row: 2,
        column: 'abstract',
        message:
          'is split at "|" into 2 abstracts; if the "|" belongs to the text, write "\\|" instead',
      },
      {
        code: 'free-text-split',
        row: 2,
        column: 'note.value',
        message:
          'is split at "|" into 3 notes; if the "|" belongs to the text, write "\\|" instead',
      },
      {
        code: 'free-text-split',
        row: 2,
        column: 'physicalDescription.note',
        message:
          'is split at "|" into 2 physical description notes; if the "|" belongs to the text, write "\\|" instead',
      },
    ]);
    expect(rows[1]?.data.warnings).toBeUndefined();
  });

  it('says nothing for an escaped bar or for notes typed one by one', () => {
    const [row] = run([
      fileRow('W1', 'W1-1', {
        abstract: 'Yellowstone \\| Grand Teton',
        'note.type': 'statement of responsibility|ownership',
        'note.value': 'one|two',
      }),
    ]);
    expect(row?.status).toBe('valid');
    expect(row?.data.warnings).toBeUndefined();
  });
});
