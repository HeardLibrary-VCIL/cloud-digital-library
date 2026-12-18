import { parseMods, rowToRecord, toModsXml, validateRecord, type ModsRecord } from '@cdl/domain';
import { readIngestSheet, validateRows, type ValidationFacts } from '@cdl/ingest';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  convertLunaExport,
  detectSchema,
  ingestSheet,
  leadingPadding,
  MODS,
  modsXsdErrors,
  PBCORE,
  readLunaExport,
  repairMojibake,
  reportMarkdown,
  rightsUriOf,
  toAuthority,
  toEdtf,
  toLanguage,
  toRelator,
  toTypeOfResource,
  VRA,
  type Conversion,
  type LunaSchema,
} from '../src/index.js';

/** The fixtures are synthetic: invented values in the column shapes of three LUNA exports. */
const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');

function convert(name: string, schema: LunaSchema): Conversion {
  return convertLunaExport(readLunaExport(fixture(name)), schema);
}

function recordAt(conversion: Conversion, index: number): ModsRecord {
  const record = conversion.records[index]?.record;
  if (record === undefined) throw new Error(`no record ${index}`);
  return record;
}

describe('readLunaExport', () => {
  it('reads a BOM, quoted cells with newlines and quotes, and skips blank rows', () => {
    const data = readLunaExport(fixture('vra.csv'));
    expect(data.headers[0]).toBe('File Name');
    expect(data.rows.map((r) => r.row)).toEqual([2, 4, 5]);
    expect(data.rows[0]?.cells['Inscription Text#1']).toBe('North ridge\r\nfrom the saddle');
    expect(data.rows[0]?.cells['Work Title#1']).toBe('North ridge from "the saddle", 1');
  });

  it('refuses duplicate headers and rows wider than the header', () => {
    expect(() => readLunaExport('a,a\r\n1,2\r\n')).toThrow(/two columns named "a"/);
    expect(() => readLunaExport('a,b\r\n1,2,3\r\n')).toThrow(/row 2 has more cells/);
  });
});

describe('detectSchema', () => {
  it('recognises each export by its signature columns', () => {
    for (const [name, schema] of [
      ['vra.csv', VRA],
      ['pbcore.csv', PBCORE],
      ['mods.csv', MODS],
    ] as const) {
      expect(detectSchema(readLunaExport(fixture(name)).headers)).toBe(schema);
    }
    expect(detectSchema(['title', 'creator'])).toBeUndefined();
  });

  it('refuses a schema whose rules claim one header twice', () => {
    const clash: LunaSchema = {
      ...MODS,
      rules: [...MODS.rules, { target: 'note', columns: { value: 'Collection Name' } }],
    };
    expect(() => convertLunaExport(readLunaExport(fixture('mods.csv')), clash)).toThrow(
      /"Collection Name" matches two rules/,
    );
  });
});

describe('VRA Core export (images)', () => {
  const conversion = convert('vra.csv', VRA);
  const first = recordAt(conversion, 0);
  const second = recordAt(conversion, 1);

  it('maps titles, the first agent (whose URIs LUNA labels as role refids) and later agents', () => {
    expect(first.titleInfo).toEqual([
      { title: 'North ridge from "the saddle", 1' },
      { type: 'alternative', title: 'North ridge from the saddle' },
    ]);
    expect(second.name).toEqual([
      {
        type: 'personal',
        namePart: 'Example, Ada, 1900-1980',
        role: ['com'],
        authority: 'naf',
        valueURI: 'http://id.loc.gov/authorities/names/no0000000001',
      },
      { type: 'personal', namePart: 'Example, Ben', role: ['pht'], authority: 'local' },
    ]);
  });

  it('maps types, Getty terms (as linked-data URIs), dates and places with GNIS ids', () => {
    expect(first.typeOfResource).toEqual(['still image']);
    expect(first.genre).toEqual([
      {
        value: 'black-and-white photographs',
        authority: 'aat',
        valueURI: 'http://vocab.getty.edu/aat/300128347',
      },
    ]);
    expect(first.originInfo).toEqual({ dateCreated: '1929?' });
    expect(first.subject?.filter((s) => s.kind === 'geographic')).toEqual([
      {
        kind: 'geographic',
        value: 'Example Peak',
        authority: 'gnis',
        valueURI: 'https://edits.nationalmap.gov/apps/gaz-domestic/public/summary/123456',
      },
    ]);
    expect(first.physicalDescription?.form?.map((f) => f.value)).toEqual([
      'photographic paper',
      'photography (process)',
    ]);
    expect(first.physicalDescription?.internetMediaType).toEqual(['image/jpeg']);
  });

  it('splits inscriptions into inscribed text, old file names and cataloger notes', () => {
    expect(first.note).toEqual([
      { type: 'content', value: 'This item may contain outdated language.' },
      { type: 'inscription', value: 'North ridge\nfrom the saddle' },
      { value: "[Cataloger's note: ID EX0001b.tif is for verso of this record.]" },
      {
        type: 'related item',
        value: 'constituent: EX0001b.tif (https://ark.example.org/ark:/99999/fk4verso)',
      },
    ]);
    expect(first.identifier).toEqual([
      { type: 'luna', value: '1001' },
      { type: 'local', value: 'EX0001a.tif' },
      { type: 'ark', value: 'https://ark.example.org/ark:/99999/fk4one' },
    ]);
  });

  it('keeps rights, location, the host collection and the file label', () => {
    expect(first.accessCondition?.[0]?.uri).toBe('http://rightsstatements.org/vocab/NoC-US/1.0/');
    expect(first.location).toEqual({
      physicalLocation: 'Example Library Special Collections',
      shelfLocator: 'Album 1',
      url: [{ value: 'https://ark.example.org/ark:/99999/fk4one', access: 'object in context' }],
    });
    expect(first.relatedItem).toEqual([{ type: 'host', title: 'Example Mountain Albums' }]);
    expect(conversion.records[0]?.label).toBe('North ridge from the saddle');
    expect(conversion.records[0]?.media).toBe('EX0001a.jpg');
  });

  it('keeps an undated date as a note and reports it', () => {
    expect(second.originInfo).toBeUndefined();
    expect(second.note).toEqual([{ type: 'date', value: 'Undated' }]);
    expect(conversion.report.warnings[0]).toEqual({
      message: 'not a date EDTF can express: kept as a date note',
      count: 1,
      examples: [{ row: 4, header: 'Work Date#1', value: 'Undated' }],
    });
  });

  it("names a book's file by File Name where LUNA exports a thumbnail URL", () => {
    expect(conversion.records[2]?.media).toBe('ex_album_1.pdf');
    expect(recordAt(conversion, 2).originInfo).toEqual({ dateCreated: '1931-08-12' });
    expect(conversion.report.warnings[1]?.message).toBe(
      'a URL, not a file name: another column names the file',
    );
  });

  it('reports unmapped columns with counts and examples, and skipped ones with reasons', () => {
    expect(conversion.report.unmapped).toEqual([
      { header: 'Mystery Field#1', filled: 1, examples: ['kept nowhere'] },
    ]);
    expect(conversion.report.skipped.map((c) => c.header)).toEqual([
      'Collection Description#1',
      'Image Measurements#1',
      'Image Measurements Type#1',
      'Image Measurements Unit#1',
      'lnexp_PAGEURL',
    ]);
    expect(conversion.report.skipped.every((c) => c.reason !== '')).toBe(true);
    const markdown = reportMarkdown('vra.csv', conversion.report, []);
    expect(markdown).toContain('| Mystery Field#1 | 1 | kept nowhere |');
    expect(markdown).toContain('MODS 3.8 XSD: valid');
  });
});

describe('PBCore export (audio)', () => {
  const conversion = convert('pbcore.csv', PBCORE);
  const first = recordAt(conversion, 0);
  const second = recordAt(conversion, 1);

  it('maps contributors to MARC relators and keeps the institution as the location', () => {
    expect(first.name).toEqual([
      { namePart: 'Speaker, Pat', role: ['spk'] },
      { namePart: 'Panel, Lee', role: ['pan'] },
      { namePart: 'Chair, Kim', role: ['mod'] },
    ]);
    expect(first.location?.physicalLocation).toBe('Example Forum Archives');
    expect(first.location?.shelfLocator).toBe('Box 1, Tape 60-1');
    expect(first.originInfo).toEqual({
      dateCreated: '1960-04-01',
      place: ['Example Auditorium'],
      publisher: ['Example Forum Archives'],
    });
  });

  it('reads subject authorities, repairing a URI and keeping a misplaced heading', () => {
    expect(first.subject).toEqual([
      { kind: 'topic', value: 'Cities and towns', authority: 'local' },
      {
        kind: 'topic',
        value: 'Urban renewal',
        authority: 'fast',
        valueURI: 'http://id.worldcat.org/fast/1162496',
      },
      { kind: 'topic', value: 'Young adults' },
      { kind: 'topic', value: 'Housing' },
      { kind: 'temporal', value: '1960-04-01' },
    ]);
  });

  it('turns descriptions into the abstract and typed notes, and drops cataloger initials', () => {
    expect(first.abstract).toEqual(['Panelists discuss "the city" in 1960.']);
    expect(first.note).toEqual([
      { type: 'series', value: 'Plenary Session' },
      { type: 'timecode', value: '@1:04 Introductions @2:25 First speaker' },
      { value: 'Recording begins partway through the first talk.' },
    ]);
    expect(second.note).toEqual([
      { value: '00:10:26 First speaker begins 00:15:05 ends' },
      { value: '00:10:26 First speaker begins (misplaced)' },
    ]);
    const warnings = Object.fromEntries(
      conversion.report.warnings.map((w) => [w.message, w.count]),
    );
    expect(warnings).toEqual({
      "cataloger's initials: left out": 2,
      'a heading in the authority column: kept as another subject': 1,
      'not a description type: kept as a note': 1,
    });
  });

  it('recognises the rights statement from its text and gathers technical details', () => {
    expect(first.accessCondition?.[0]?.uri).toBe('http://rightsstatements.org/vocab/InC/1.0/');
    expect(first.typeOfResource).toEqual(['sound recording']);
    expect(first.language).toEqual(['eng']);
    expect(first.physicalDescription).toEqual({
      extent: ['0:39:15'],
      form: [{ value: '1/4 inch audio cassette' }],
      internetMediaType: ['audio/mpeg'],
      note: [
        'Generation: Audio/Original recording; standard: MPEG Audio; encoding: mp3; ' +
          'recording started at 12:00:00 PM; data rate: 128 kbps; bit depth: 16 bits; ' +
          'sampling rate: 44.1 kHz; tracks: 1 audio track; channels: dual-channel mono.',
      ],
    });
    expect(first.identifier?.find((i) => i.type === 'local')?.value).toBe('forum_60-1');
  });
});

describe('MODS export (video)', () => {
  const conversion = convert('mods.csv', MODS);
  const record = recordAt(conversion, 0);

  it('merges repeated names and reports a role without a name', () => {
    expect(record.name).toEqual([
      { namePart: 'Example, Ana', role: ['ive'], authority: 'local' },
      { namePart: 'Asker, Rae', role: ['ivr'], authority: 'local' },
    ]);
    expect(conversion.report.warnings.map((w) => w.message)).toEqual([
      'a name role or URI without a name: left out',
    ]);
  });

  it('maps languages from 639-2 and 639-1 URIs, subjects of every kind and relations', () => {
    expect(record.language).toEqual(['eng', 'spa']);
    expect(record.subject?.map((s) => [s.kind, s.authority])).toEqual([
      ['topic', 'local'],
      ['name', 'naf'],
      ['geographic', 'tgn'],
      ['topic', 'local'],
      ['topic', 'fast'],
    ]);
    expect(record.note?.at(-1)).toEqual({
      type: 'related item',
      value:
        'succeeding: Ana Example Follow-up Interview (Ana_Example_Follow-up_2024-07-20.mp4, ' +
        'https://ark.example.org/ark:/99999/fk4vid2)',
    });
    expect(record.physicalDescription?.digitalOrigin).toBe('born digital');
    expect(record.accessCondition?.[0]?.uri).toBe('http://rightsstatements.org/vocab/InC/1.0/');
  });
});

describe('every converted record', () => {
  const all = [
    convert('vra.csv', VRA),
    convert('pbcore.csv', PBCORE),
    convert('mods.csv', MODS),
  ].flatMap((c) => c.records.map((r) => r.record));

  it('is valid, XSD-valid MODS 3.8, and round trips through MODS XML', async () => {
    expect(all).toHaveLength(6);
    for (const record of all) {
      expect(validateRecord(record).ok).toBe(true);
      const parsed = parseMods(toModsXml(record));
      expect(parsed.ok && parsed.record).toEqual(record);
    }
    expect(await modsXsdErrors(all.map(toModsXml))).toEqual([]);
  });
});

describe('ingestSheet', () => {
  const [single, other] = convert('vra.csv', VRA).records;
  if (single === undefined || other === undefined) throw new Error('fixture records missing');
  const csv = ingestSheet(
    [
      {
        accession: 'EX0001a',
        record: single.record,
        workType: 'image',
        files: [{ filename: 'EX0001a.jpg', label: 'North ridge' }],
      },
      {
        accession: 'EX-ALBUM',
        record: other.record,
        workType: 'image',
        behavior: 'paged',
        files: [{ filename: 'EX-ALBUM/0001.jpg' }, { filename: 'EX-ALBUM/0002.jpg' }],
      },
    ],
    'public',
  );

  it('passes the batch validator and describes each work on its first row only', () => {
    const sheet = readIngestSheet(csv);
    if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
    const paths = sheet.rows.map((row) => row.extras['filename'] ?? '');
    const facts: ValidationFacts = {
      files: new Map(paths.map((path) => [path, { key: path, size: 1, etag: '"x"' }])),
      types: new Map(paths.map((path) => [path, { mime: 'image/jpeg', source: 'content' }])),
      conflicts: {
        existingWorks: new Set(),
        existingFileSets: new Set(),
        reservedWorks: new Set(),
        reservedFileSets: new Set(),
      },
    };
    const rows = validateRows(sheet.rows, facts);
    expect(rows.flatMap((row) => row.errors)).toEqual([]);
    expect(rows.map((row) => row.status)).toEqual(['valid', 'valid', 'valid']);
    expect(rows.map((row) => row.data.fileAccessionNumber)).toEqual([
      'EX0001a-01',
      'EX-ALBUM-01',
      'EX-ALBUM-02',
    ]);
    expect(rows[0]?.data.work?.mods).toEqual(single.record);
    expect(rows[1]?.data.work).toMatchObject({ visibility: 'public', behavior: 'paged' });
    expect(rows[2]?.data.work).toBeUndefined();
    const continuation = sheet.rows[2]?.cells ?? {};
    expect(Object.values(continuation).every((cell) => cell === '')).toBe(true);
    expect(rowToRecord(sheet.rows[0]?.cells ?? {})).toEqual({ ok: true, record: single.record });
  });
});

describe('value conversions', () => {
  it('reads LUNA dates as EDTF', () => {
    expect(toEdtf('1931')).toBe('1931');
    expect(toEdtf('[1929]')).toBe('1929?');
    expect(toEdtf('8/12/1931')).toBe('1931-08-12');
    expect(toEdtf('2/30/1931')).toBeUndefined();
    expect(toEdtf('Undated')).toBeUndefined();
  });

  it('maps role terms and relator URIs to MARC relator codes', () => {
    expect(toRelator('Panelist')).toBe('pan');
    expect(toRelator('printers (people)')).toBe('prt');
    expect(toRelator('http://id.loc.gov/vocabulary/relators/com')).toBe('com');
    expect(toRelator('Narrator of sorts')).toBeUndefined();
  });

  it('reads authority cells', () => {
    expect(toAuthority('lcoal')).toEqual({ authority: 'local' });
    expect(toAuthority('GNIS: 42')).toEqual({
      authority: 'gnis',
      valueURI: 'https://edits.nationalmap.gov/apps/gaz-domestic/public/summary/42',
    });
    expect(toAuthority('http://viaf.org/viaf/1')).toEqual({
      authority: 'viaf',
      valueURI: 'http://viaf.org/viaf/1',
    });
    expect(toAuthority('https://example.org/term/1')).toEqual({
      valueURI: 'https://example.org/term/1',
    });
    expect(toAuthority('Young adults')).toBeUndefined();
  });

  it('reads languages, rights texts and resource types', () => {
    expect(toLanguage('Spanish')).toBe('spa');
    expect(toLanguage('http://id.loc.gov/vocabulary/iso639-1/es')).toBe('spa');
    expect(toLanguage('Klingon')).toBeUndefined();
    expect(rightsUriOf('Some other\nstatement')).toBeUndefined();
    expect(toTypeOfResource('http://id.loc.gov/vocabulary/resourceTypes/aud')).toBe(
      'sound recording',
    );
    expect(toTypeOfResource('Moving image')).toBe('moving image');
  });
});

describe('leadingPadding', () => {
  it('counts NUL bytes before an MPEG frame or ID3 tag, and nothing else', () => {
    expect(leadingPadding(new Uint8Array([0, 0, 0, 0xff, 0xfb, 0x90]))).toBe(3);
    expect(leadingPadding(new Uint8Array([0, 0x49, 0x44, 0x33]))).toBe(1);
    expect(leadingPadding(new Uint8Array([0xff, 0xfb, 0x90]))).toBe(0);
    expect(leadingPadding(new Uint8Array([0, 0, 0x12, 0x34, 0x56]))).toBe(0);
    expect(leadingPadding(new Uint8Array([0, 0, 0]))).toBe(0);
  });
});

describe('repairMojibake', () => {
  it('turns UTF-8 read as Windows-1252 back into text and leaves other text alone', () => {
    expect(repairMojibake('the panel, \u00e2\u20ac\u0153in and out\u00e2\u20ac\u009d; 03:24')).toBe(
      'the panel, \u201cin and out\u201d; 03:24',
    );
    expect(repairMojibake('Ch\u00c3\u00a1vez, X\u00c3\u00b3chitl')).toBe(
      'Ch\u00e1vez, X\u00f3chitl',
    );
    expect(repairMojibake('d\u00c3\u0192\u00c2\u00a9tente')).toBe('d\u00e9tente');
    expect(repairMojibake('Chávez, Xóchitl — “quoted”, 50 °C, Â')).toBe(
      'Chávez, Xóchitl — “quoted”, 50 °C, Â',
    );
  });
});
