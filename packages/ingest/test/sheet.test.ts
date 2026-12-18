import { describe, expect, it } from 'vitest';
import { MAX_SHEET_ROWS } from '../src/layout.js';
import { readIngestSheet } from '../src/sheet.js';
import { csv, fileRow } from './support.js';

describe('readIngestSheet', () => {
  it('reads rows with their spreadsheet row numbers, skipping blank rows', () => {
    const sheet = readIngestSheet(
      `${csv([fileRow('W1', 'W1-1'), fileRow('W2', 'W2-1')])}\r\n,,,,\r\n${csv([fileRow('W3', 'W3-1')]).split('\r\n')[1] ?? ''}\r\n`,
    );
    expect(
      sheet.ok && sheet.rows.map((row) => [row.row, row.extras['work_accession_number']]),
    ).toEqual([
      [2, 'W1'],
      [3, 'W2'],
      [5, 'W3'],
    ]);
  });

  it('reports missing, unknown and duplicate columns as sheet issues', () => {
    const sheet = readIngestSheet(
      'work_accession_number,filename,colour,colour\r\nW1,a.tif,red,blue\r\n',
    );
    expect(sheet.ok).toBe(false);
    if (sheet.ok) return;
    expect(sheet.issues.every((issue) => issue.code === 'sheet-invalid')).toBe(true);
    expect(sheet.issues.map((issue) => issue.message)).toEqual([
      'column colour: not a profile column',
      'column colour: duplicate column',
      'column colour: not a profile column',
      'column file_accession_number: required column is missing',
      'column role: required column is missing',
      'column titleInfo.title: required column is missing',
    ]);
  });

  it('refuses malformed CSV, sheets without data rows and oversized sheets', () => {
    expect(readIngestSheet('a,"b\r\n')).toMatchObject({
      ok: false,
      issues: [{ code: 'sheet-invalid' }],
    });
    expect(readIngestSheet(csv([], Object.keys(fileRow('W', 'F'))))).toMatchObject({
      ok: false,
      issues: [{ code: 'sheet-invalid', message: 'the sheet has no data rows' }],
    });
    const many = Array.from({ length: MAX_SHEET_ROWS + 1 }, (_, i) => fileRow(`W${i}`, `F${i}`));
    expect(readIngestSheet(csv(many))).toMatchObject({
      ok: false,
      issues: [{ code: 'too-many-rows' }],
    });
  });
});
