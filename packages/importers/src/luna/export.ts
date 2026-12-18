import { parse } from 'csv-parse/sync';

/**
 * A LUNA CSV export: one row per media record, multi-valued fields as numbered columns
 * (`subject#1`, `subject#2`, `Subject Term 2#1`), cells that may hold newlines and quotes.
 */
export interface LunaExport {
  readonly headers: readonly string[];
  /** Data rows as header -> cell (untrimmed); `row` is the spreadsheet row (header = 1). */
  readonly rows: readonly LunaRow[];
}

export interface LunaRow {
  readonly row: number;
  readonly cells: Readonly<Record<string, string>>;
}

/** Parses a LUNA export (RFC 4180, UTF-8 with or without BOM). Blank rows are skipped. */
export function readLunaExport(csv: string): LunaExport {
  const table: string[][] = parse(csv, { bom: true, relax_column_count: true });
  const [headerRow, ...dataRows] = table;
  if (headerRow === undefined) throw new Error('the export is empty');
  const headers = headerRow.map((header) => header.trim());
  const duplicate = headers.find((header, index) => headers.indexOf(header) !== index);
  if (duplicate !== undefined) throw new Error(`the export has two columns named "${duplicate}"`);
  const rows: LunaRow[] = [];
  dataRows.forEach((cells, index) => {
    if (cells.every((cell) => cell.trim() === '')) return;
    if (cells.length > headers.length && cells.slice(headers.length).some((c) => c.trim() !== '')) {
      throw new Error(`row ${index + 2} has more cells than the header has columns`);
    }
    rows.push({
      row: index + 2,
      cells: Object.fromEntries(headers.map((header, column) => [header, cells[column] ?? ''])),
    });
  });
  return { headers, rows };
}
