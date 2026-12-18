import { PROFILE_COLUMNS, recordToRow, type ModsRecord } from '@cdl/domain';
import type { ExportedWork } from '@cdl/db';
import { stringify } from 'csv-stringify/sync';
import { neutralizeFormula } from './formula.js';

/**
 * The metadata sheet (ADR 0027): one row per work, `id`, `version` and `accession_number`
 * followed by every MODS profile column of ADR 0012 in profile order. Exports write it;
 * re-imports read it back, so an export that is edited and imported again round-trips.
 */

export const SHEET_COLUMNS = {
  id: 'id',
  version: 'version',
  accessionNumber: 'accession_number',
} as const;

/** Every column of an exported sheet, in order. */
export const EXPORT_HEADERS: readonly string[] = [
  SHEET_COLUMNS.id,
  SHEET_COLUMNS.version,
  SHEET_COLUMNS.accessionNumber,
  ...PROFILE_COLUMNS.map((column) => column.header),
];

/** UTF-8 byte order mark: spreadsheets then read the file as UTF-8 (the import accepts it). */
export const BOM = '\uFEFF';

/** One work as sheet cells, every cell neutralized against formula injection. */
export function exportRow(work: ExportedWork): string[] {
  const cells = recordToRow(work.mods as ModsRecord);
  return [
    work.id,
    String(work.version),
    work.accessionNumber,
    ...PROFILE_COLUMNS.map((column) => cells[column.header] ?? ''),
  ].map(neutralizeFormula);
}

/** CSV text for `rows` (RFC 4180, CRLF), to append to a sheet. */
export function csvLines(rows: readonly (readonly string[])[]): string {
  return stringify(rows as string[][], { record_delimiter: '\r\n' });
}
