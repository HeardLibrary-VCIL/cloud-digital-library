import { describe, expect, it } from 'vitest';
import {
  PROFILE_COLUMNS,
  readSheet,
  readTable,
  recordToRow,
  rowToRecord,
  writeSheet,
  type ModsRecord,
  type RowResult,
  type SheetResult,
} from '../src/index.js';
import { GOLDEN, golden, goldenRecord } from './support.js';

const minimal: ModsRecord = { titleInfo: [{ title: 'Untitled' }] };

function sheetOk(result: SheetResult) {
  if (!result.ok) throw new Error(`sheet rejected: ${JSON.stringify(result.issues)}`);
  return result;
}

function recordOf(result: RowResult): ModsRecord {
  if (!result.ok) throw new Error(`row rejected: ${JSON.stringify(result.issues)}`);
  return result.record;
}

describe('profile columns', () => {
  it('are derived from the profile, one per leaf path', () => {
    expect(PROFILE_COLUMNS.map((column) => column.header)).toStrictEqual([
      'titleInfo.type',
      'titleInfo.nonSort',
      'titleInfo.title',
      'titleInfo.subTitle',
      'titleInfo.partNumber',
      'titleInfo.partName',
      'name.type',
      'name.namePart',
      'name.role',
      'name.authority',
      'name.authorityURI',
      'name.valueURI',
      'typeOfResource',
      'genre.value',
      'genre.authority',
      'genre.authorityURI',
      'genre.valueURI',
      'originInfo.dateCreated',
      'originInfo.dateIssued',
      'originInfo.place',
      'originInfo.publisher',
      'originInfo.edition',
      'language',
      'physicalDescription.extent',
      'physicalDescription.form.value',
      'physicalDescription.form.authority',
      'physicalDescription.form.authorityURI',
      'physicalDescription.form.valueURI',
      'physicalDescription.internetMediaType',
      'physicalDescription.digitalOrigin',
      'physicalDescription.note',
      'abstract',
      'note.type',
      'note.value',
      'subject.kind',
      'subject.value',
      'subject.nameType',
      'subject.authority',
      'subject.authorityURI',
      'subject.valueURI',
      'relatedItem.type',
      'relatedItem.title',
      'relatedItem.identifier',
      'relatedItem.url',
      'identifier.type',
      'identifier.value',
      'location.physicalLocation',
      'location.shelfLocator',
      'location.url.value',
      'location.url.usage',
      'location.url.access',
      'location.url.note',
      'accessCondition.type',
      'accessCondition.value',
      'accessCondition.uri',
    ]);
  });

  it('group aligned columns under their outermost repeat', () => {
    const groupOf = (header: string) => PROFILE_COLUMNS.find((c) => c.header === header)?.group;
    expect(groupOf('name.role')).toBe('name');
    expect(groupOf('physicalDescription.form.value')).toBe('physicalDescription.form');
    expect(groupOf('physicalDescription.extent')).toBe('physicalDescription.extent');
    expect(groupOf('location.url.note')).toBe('location.url');
    expect(groupOf('originInfo.dateCreated')).toBeUndefined();
  });
});

describe('CSV sheet (golden)', () => {
  const records = GOLDEN.map(goldenRecord);
  const sheet = writeSheet(
    records.map((record, i) => ({ record, extras: { accession_number: `ACC-${i + 1}` } })),
    { extraColumns: ['accession_number'] },
  );

  it('writes the golden sheet', () => {
    expect(sheet).toBe(golden('sheet.csv', sheet));
  });

  it('reads the golden sheet back to the golden records', () => {
    const result = sheetOk(
      readSheet(golden('sheet.csv', sheet), { extraColumns: ['accession_number'] }),
    );
    expect(result.rows.map((row) => recordOf(row.result))).toStrictEqual(records);
    expect(result.rows.map((row) => [row.row, row.extras])).toStrictEqual([
      [2, { accession_number: 'ACC-1' }],
      [3, { accession_number: 'ACC-2' }],
      [4, { accession_number: 'ACC-3' }],
    ]);
  });

  it('can leave out columns no record uses', () => {
    const text = writeSheet([{ record: minimal }], { omitEmptyColumns: true });
    expect(text).toBe('titleInfo.title\r\nUntitled\r\n');
  });
});

describe('CSV cells', () => {
  it('aligns repeats across a group and nests roles with ";"', () => {
    const record: ModsRecord = {
      ...minimal,
      name: [
        { namePart: 'A', role: ['aut', 'pht'] },
        { namePart: 'B', type: 'corporate' },
      ],
    };
    expect(recordToRow(record)).toStrictEqual({
      'titleInfo.title': 'Untitled',
      'name.type': '|corporate',
      'name.namePart': 'A|B',
      'name.role': 'aut;pht|',
    });
    expect(recordOf(rowToRecord(recordToRow(record)))).toStrictEqual(record);
  });

  it('escapes separators and backslashes only where they would split', () => {
    const record: ModsRecord = {
      titleInfo: [{ title: 'a|b;c\\d' }],
      originInfo: { edition: 'x|y;z\\' },
      name: [{ namePart: 'n;m|o' }],
    };
    expect(recordToRow(record)).toStrictEqual({
      'titleInfo.title': 'a\\|b;c\\\\d',
      'originInfo.edition': 'x|y;z\\',
      'name.namePart': 'n;m\\|o',
    });
    expect(recordOf(rowToRecord(recordToRow(record)))).toStrictEqual(record);
  });

  it('keeps an unknown escape literally', () => {
    expect(recordOf(rowToRecord({ 'titleInfo.title': 'C:\\path\\x' }))).toStrictEqual({
      titleInfo: [{ title: 'C:\\path\\x' }],
    });
  });

  it('trims cells and segments', () => {
    const row = { 'titleInfo.title': '  A  |  B ', 'titleInfo.type': ' | alternative ' };
    expect(recordOf(rowToRecord(row))).toStrictEqual({
      titleInfo: [{ title: 'A' }, { type: 'alternative', title: 'B' }],
    });
  });

  it.each([
    [
      'misaligned group columns',
      { 'titleInfo.title': 'A|B', 'titleInfo.type': 'alternative' },
      [
        {
          column: 'titleInfo.type',
          message:
            'has 1 value (no "|") but other titleInfo columns have 2: give every titleInfo column 2, ' +
            'leaving a value empty between bars where there is none (as in "a||c")',
        },
      ],
    ],
    [
      'an entry that is empty in every column',
      { 'titleInfo.title': 'A||B', 'titleInfo.type': '||alternative' },
      [{ column: 'titleInfo', repeat: 2, message: 'value 2 is empty in every titleInfo column' }],
    ],
    [
      'an empty role between ";"',
      { 'titleInfo.title': 'A', 'name.namePart': 'N', 'name.role': 'aut;;pht' },
      [{ column: 'name.role', repeat: 1, message: 'has an empty value between ";"' }],
    ],
    [
      'a profile violation, located by column and repeat',
      { 'titleInfo.title': 'A', 'name.namePart': 'N|M', 'name.role': 'aut|photographer' },
      [
        {
          column: 'name.role',
          repeat: 2,
          message: 'must be a three-letter MARC relator code such as pht',
        },
      ],
    ],
    [
      'a record-level rule',
      { 'titleInfo.title': 'A', 'titleInfo.type': 'alternative' },
      [
        {
          column: 'titleInfo',
          message: 'needs exactly one primary title (a title without a type); found 0',
        },
      ],
    ],
    [
      'an invalid date',
      { 'titleInfo.title': 'A', 'originInfo.dateCreated': 'circa 1890' },
      [
        {
          column: 'originInfo.dateCreated',
          message:
            'must be an EDTF level 0 or 1 date (e.g. 1923, 1923-04, 192X, 1920/1929); did you mean "1890~"?',
        },
      ],
    ],
  ])('reports %s', (_label, row, issues) => {
    const result = rowToRecord(row);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.issues).toStrictEqual(issues);
  });
});

describe('CSV sheets', () => {
  it('rejects unknown, duplicate and missing columns', () => {
    const result = readSheet('titleInfo.title,colour,colour,\r\nA,red,blue,\r\n');
    expect(!result.ok && result.issues).toStrictEqual([
      { row: 1, column: 'colour', message: 'not a profile column' },
      { row: 1, column: 'colour', message: 'duplicate column' },
      { row: 1, column: 'colour', message: 'not a profile column' },
      { row: 1, message: 'a column has no header' },
    ]);
    const missing = readSheet('abstract\r\nx\r\n');
    expect(!missing.ok && missing.issues).toStrictEqual([
      { row: 1, column: 'titleInfo.title', message: 'required column is missing' },
    ]);
  });

  it('reads raw tables for callers that convert rows themselves', () => {
    const table = readTable(' file ,titleInfo.title\r\n a.tif , padded \r\n,\r\nb.tif,\r\n', {
      extraColumns: ['file'],
    });
    expect(table).toStrictEqual({
      ok: true,
      headers: ['file', 'titleInfo.title'],
      rows: [
        { row: 2, cells: { 'titleInfo.title': ' padded ' }, extras: { file: 'a.tif' } },
        { row: 4, cells: { 'titleInfo.title': '' }, extras: { file: 'b.tif' } },
      ],
    });
    const missing = readTable('titleInfo.title\r\nA\r\n', { requiredColumns: ['file'] });
    expect(!missing.ok && missing.issues).toStrictEqual([
      { row: 1, column: 'file', message: 'required column is missing' },
    ]);
  });

  it('rejects malformed CSV and empty files', () => {
    expect(readSheet('titleInfo.title,abstract\r\nA\r\n').ok).toBe(false);
    expect(readSheet('').ok).toBe(false);
  });

  it('accepts a UTF-8 BOM, LF line ends and quoted cells; skips blank rows', () => {
    const result = sheetOk(
      readSheet('\uFEFFtitleInfo.title,abstract\n"A, ""quoted""","line 1\nline 2"\n,\n\nB,\n'),
    );
    expect(result.rows.map((row) => [row.row, recordOf(row.result)])).toStrictEqual([
      [2, { titleInfo: [{ title: 'A, "quoted"' }], abstract: ['line 1\nline 2'] }],
      [4, { titleInfo: [{ title: 'B' }] }],
    ]);
  });

  it('reports row issues with the spreadsheet row number', () => {
    const result = sheetOk(readSheet('titleInfo.title,language\r\nA,eng\r\nB,english\r\n'));
    const [, second] = result.rows;
    expect(second?.result).toStrictEqual({
      ok: false,
      issues: [
        {
          row: 3,
          column: 'language',
          repeat: 1,
          message: 'must be an ISO 639-2/B code such as eng; did you mean "eng"?',
        },
      ],
    });
  });
});

describe('fix-it messages (ADR 0056)', () => {
  const issuesOf = (row: Record<string, string>, options = {}) => {
    const result = rowToRecord({ 'titleInfo.title': 'A', ...row }, options);
    return result.ok ? [] : result.issues.map((issue) => `${issue.column ?? ''}: ${issue.message}`);
  };

  it('names the controlled values and the one meant', () => {
    expect(issuesOf({ 'name.namePart': 'X', 'name.type': 'Personal' })).toStrictEqual([
      'name.type: must be one of "personal", "corporate", "conference", "family"; did you mean "personal"?',
    ]);
  });

  it('suggests a relator code for a role code in capitals, a relator URI or a known term', () => {
    const role = (value: string, options = {}) =>
      issuesOf({ 'name.namePart': 'X', 'name.role': value }, options).join('\n');
    expect(role('PHT')).toMatch(/; did you mean "pht"\?$/);
    expect(role('http://id.loc.gov/vocabulary/relators/pht')).toMatch(/; did you mean "pht"\?$/);
    expect(
      role('photographer', {
        relatorCode: (t: string) => (t === 'photographer' ? 'pht' : undefined),
      }),
    ).toMatch(/; did you mean "pht"\?$/);
    expect(role('photographer')).not.toMatch(/did you mean/);
  });

  it('suggests the accepted form of a rights URI', () => {
    expect(
      issuesOf({
        'accessCondition.type': 'use and reproduction',
        'accessCondition.uri': 'https://rightsstatements.org/page/NoC-US/1.0/',
      }).join(),
    ).toMatch(/; did you mean "http:\/\/rightsstatements\.org\/vocab\/NoC-US\/1\.0\/"\?$/);
  });

  it('names the values of a controlled column left empty where it is required', () => {
    expect(
      issuesOf({ 'accessCondition.uri': 'http://rightsstatements.org/vocab/NoC-US/1.0/' }),
    ).toStrictEqual([
      'accessCondition.type: is required here and must be one of "use and reproduction", "restriction on access"',
    ]);
  });

  it('says how to line up misaligned repeats', () => {
    expect(issuesOf({ 'subject.value': 'a|b|c', 'subject.kind': 'topic|topic' })).toStrictEqual([
      'subject.kind: has 2 values separated by "|" but other subject columns have 3: give every subject column 3, leaving a value empty between bars where there is none (as in "a||c")',
    ]);
  });

  it('suggests the column an unknown header means, and still refuses it', () => {
    const result = readTable('Title,langauge,colour\r\nA,eng,red\r\n', {
      extraColumns: ['filename'],
    });
    expect(!result.ok && result.issues).toStrictEqual([
      {
        row: 1,
        column: 'Title',
        message:
          'not a profile column; did you mean "titleInfo.title" or "relatedItem.title"? (headers are case-sensitive)',
      },
      {
        row: 1,
        column: 'langauge',
        message: 'not a profile column; did you mean "language"? (headers are case-sensitive)',
      },
      { row: 1, column: 'colour', message: 'not a profile column' },
      { row: 1, column: 'titleInfo.title', message: 'required column is missing' },
    ]);
  });

  it('names the spreadsheet row of a shifted or unclosed row', () => {
    expect(readTable('titleInfo.title,abstract\r\nA,b\r\nB,c,d\r\n')).toStrictEqual({
      ok: false,
      issues: [
        {
          row: 3,
          message:
            'row 3 has 3 cells but the header row has 2: a comma outside quotes, or a cell added or deleted, shifts the row',
        },
      ],
    });
    expect(readTable('titleInfo.title,abstract\r\nA,"b\r\n')).toStrictEqual({
      ok: false,
      issues: [
        { row: 2, message: 'a quoted cell starting on row 2 is never closed: add the missing "' },
      ],
    });
  });
});
