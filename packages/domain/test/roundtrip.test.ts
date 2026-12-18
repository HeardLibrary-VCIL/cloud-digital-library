import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  parseMods,
  readSheet,
  recordToRow,
  rowToRecord,
  toModsCollectionXml,
  toModsXml,
  validateRecord,
  writeSheet,
  type ModsRecord,
} from '../src/index.js';
import { record } from './arbitraries.js';
import { fixture, GOLDEN, goldenRecord, xsdErrors } from './support.js';

function fromMods(xml: string): ModsRecord {
  const result = parseMods(xml);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  if (result.warnings.length > 0) throw new Error(JSON.stringify(result.warnings));
  return result.record;
}

function fromSheet(csv: string): ModsRecord[] {
  const result = readSheet(csv);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.rows.map(({ result: row }) => {
    if (!row.ok) throw new Error(JSON.stringify(row.issues));
    return row.record;
  });
}

describe('round trips (property-based)', () => {
  it('generated records are valid', () => {
    fc.assert(fc.property(record, (r) => validateRecord(r).ok));
  });

  it('profile -> CSV row -> profile is the identity', () => {
    fc.assert(
      fc.property(record, (r) => {
        const back = rowToRecord(recordToRow(r));
        expect(back).toStrictEqual({ ok: true, record: r });
      }),
      { numRuns: 500 },
    );
  });

  it('profile -> MODS -> profile is the identity', () => {
    fc.assert(
      fc.property(record, (r) => {
        expect(fromMods(toModsXml(r))).toStrictEqual(r);
      }),
      { numRuns: 500 },
    );
  });

  it('CSV -> profile -> MODS -> profile is the identity', () => {
    fc.assert(
      fc.property(fc.array(record, { minLength: 1, maxLength: 4 }), (records) => {
        const fromCsv = fromSheet(writeSheet(records.map((r) => ({ record: r }))));
        expect(fromCsv).toStrictEqual(records);
        expect(fromCsv.map((r) => fromMods(toModsXml(r)))).toStrictEqual(fromCsv);
      }),
      { numRuns: 200 },
    );
  });

  it('serialized generated records are valid MODS 3.8', async () => {
    const records = fc.sample(record, { numRuns: 200, seed: 42 });
    expect(
      await xsdErrors([toModsCollectionXml(records), ...records.slice(0, 20).map(toModsXml)]),
    ).toStrictEqual([]);
  });
});

describe('round trips (golden)', () => {
  it('golden sheet -> profile -> MODS -> profile is the identity', () => {
    const records = GOLDEN.map(goldenRecord);
    const sheet = fixture('golden/sheet.csv');
    const result = readSheet(sheet, { extraColumns: ['accession_number'] });
    expect(result.ok).toBe(true);
    const fromCsv = result.ok ? result.rows.map((row) => row.result.ok && row.result.record) : [];
    expect(fromCsv).toStrictEqual(records);
    expect(records.map((r) => fromMods(toModsXml(r)))).toStrictEqual(records);
  });
});
