import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { z } from 'zod';
import {
  COLUMN_VOCABULARIES,
  columnSuggestions,
  edtfSuggestion,
  languageCodeFor,
  quotedChoices,
  rightsUriSuggestion,
  vocabularySuggestion,
} from './hints.js';
import { ModsRecordSchema, validateRecord, type ModsRecord } from './profile.js';

/**
 * CSV ⇄ profile mapping (build plan §6.5, ADR 0012).
 *
 * - Every column header is a profile path with array positions removed, e.g.
 *   `titleInfo.title`, `name.role`, `originInfo.dateCreated`. The column list is derived
 *   from the zod profile, so it can never drift from it.
 * - Repeats are separated by `|`. Columns under the same outermost repeatable element (all
 *   `name.*` columns, all `subject.*` columns, ...) are aligned by position: the second
 *   segment of `name.namePart` and of `name.role` describe the same name.
 * - A repeat inside a repeat (only `name.role`) uses `;`.
 * - In a column that splits, `\|`, `\;` and `\\` stand for a literal `|`, `;` and `\`; any
 *   other backslash is literal. Single-valued columns are taken verbatim.
 * - Cells and segments are trimmed; an empty cell means "no value".
 */

export interface ProfileColumn {
  /** Header text, e.g. `name.role`. */
  readonly header: string;
  /** Keys from the record root to the value. */
  readonly keys: readonly string[];
  /** Positions in `keys` that are arrays (at most two). */
  readonly arrayAt: readonly number[];
  /** Header prefix of the outermost repeatable element, or undefined if single-valued. */
  readonly group?: string;
}

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (current instanceof z.ZodOptional || current instanceof z.ZodExactOptional) {
    current = current.unwrap() as z.ZodType;
  }
  return current;
}

function deriveColumns(
  schema: z.ZodType,
  keys: string[],
  arrayAt: number[],
  out: ProfileColumn[],
): void {
  const node = unwrap(schema);
  if (node instanceof z.ZodArray) {
    deriveColumns(node.element as z.ZodType, keys, [...arrayAt, keys.length - 1], out);
    return;
  }
  if (node instanceof z.ZodObject) {
    for (const key of Object.keys(node.shape)) {
      const child: unknown = node.shape[key];
      if (child instanceof z.ZodType) deriveColumns(child, [...keys, key], arrayAt, out);
    }
    return;
  }
  const [first, second] = arrayAt;
  if (arrayAt.length > 2 || (second !== undefined && second !== keys.length - 1)) {
    // Only a list of plain values may sit inside a repeat (`name.role`); see ADR 0012.
    throw new Error(`profile path ${keys.join('.')} nests repeats too deeply for CSV`);
  }
  const column: ProfileColumn = { header: keys.join('.'), keys, arrayAt };
  out.push(first === undefined ? column : { ...column, group: keys.slice(0, first + 1).join('.') });
}

/** Every profile column, in profile order. */
export const PROFILE_COLUMNS: readonly ProfileColumn[] = (() => {
  const columns: ProfileColumn[] = [];
  deriveColumns(ModsRecordSchema, [], [], columns);
  return columns;
})();

const COLUMN_BY_HEADER = new Map(PROFILE_COLUMNS.map((column) => [column.header, column]));

export const REQUIRED_COLUMNS = ['titleInfo.title'] as const;

/** A problem in a sheet. `row` is the spreadsheet row (the header is row 1). */
export interface CsvIssue {
  readonly row?: number;
  readonly column?: string;
  /** 1-based position within a repeated column. */
  readonly repeat?: number;
  readonly message: string;
}

export type Row = Readonly<Record<string, string>>;

export type RowResult =
  | { readonly ok: true; readonly record: ModsRecord }
  | { readonly ok: false; readonly issues: readonly CsvIssue[] };

function escapeSegment(value: string, separators: string): string {
  let result = value.replace(/\\/g, '\\\\');
  for (const separator of separators) result = result.split(separator).join(`\\${separator}`);
  return result;
}

/** Splits on unescaped `separator`, keeping escape sequences intact for a later pass. */
function splitRaw(cell: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < cell.length; i++) {
    const char = cell[i] ?? '';
    if (char === '\\' && i + 1 < cell.length) {
      current += char + (cell[i + 1] ?? '');
      i += 1;
    } else if (char === separator) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function unescapeSegment(raw: string, separators: string): string {
  let result = '';
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i] ?? '';
    const next = raw[i + 1];
    if (char === '\\' && next !== undefined && (next === '\\' || separators.includes(next))) {
      result += next;
      i += 1;
    } else {
      result += char;
    }
  }
  return result;
}

function getAt(value: unknown, keys: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of keys) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function setAt(target: Record<string, unknown>, keys: readonly string[], value: unknown): void {
  let current = target;
  keys.forEach((key, index) => {
    if (index === keys.length - 1) {
      current[key] = value;
      return;
    }
    const next = current[key];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      current[key] = created;
      current = created;
    } else {
      current = next as Record<string, unknown>;
    }
  });
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function cellFor(record: ModsRecord, column: ProfileColumn): string {
  const [outer, inner] = column.arrayAt;
  if (outer === undefined) {
    const value = getAt(record, column.keys);
    return typeof value === 'string' ? value : '';
  }
  const items = asArray(getAt(record, column.keys.slice(0, outer + 1)));
  const rest = column.keys.slice(outer + 1);
  const segments = items.map((item) => {
    if (inner === undefined) {
      const value = getAt(item, rest);
      return typeof value === 'string' ? escapeSegment(value, '|') : '';
    }
    const values = asArray(getAt(item, column.keys.slice(outer + 1, inner + 1)));
    return values.map((value) => escapeSegment(String(value), '|;')).join(';');
  });
  return segments.some((segment) => segment !== '') ? segments.join('|') : '';
}

/** Converts a record to one CSV row (header -> cell); empty columns are omitted. */
export function recordToRow(record: ModsRecord): Record<string, string> {
  const row: Record<string, string> = {};
  for (const column of PROFILE_COLUMNS) {
    const cell = cellFor(record, column);
    if (cell !== '') row[column.header] = cell;
  }
  return row;
}

/** Maps a record path from the validator (`['name', 1, 'role', 0]`) to a CSV location. */
function locate(path: readonly (string | number)[]): Pick<CsvIssue, 'column' | 'repeat'> {
  const keys = path.filter((key): key is string => typeof key === 'string');
  const firstIndex = path.findIndex((key) => typeof key === 'number');
  const repeat = firstIndex === -1 ? undefined : (path[firstIndex] as number) + 1;
  // Object-level issues (e.g. "needs a statement or a URI") name the group, e.g. `accessCondition`.
  const column = keys.join('.') || '(record)';
  return repeat === undefined ? { column } : { column, repeat };
}

export interface RowToRecordOptions {
  /**
   * The MARC relator code a role term stands for (`photographer` → `pht`), so a refused role can
   * say which code to write; the labels live with the coded terms (`@cdl/db`).
   */
  readonly relatorCode?: (term: string) => string | undefined;
}

const DATE_COLUMNS = new Set(['originInfo.dateCreated', 'originInfo.dateIssued']);

/**
 * A profile message for the cell value `value` of `column`, with what to write instead when the
 * value is a common near miss (ADR 0056): an EDTF date for `c1898`, a language code for
 * `English`, a relator code for `photographer`, the accepted form of a rights URI, a controlled
 * value in its exact spelling.
 */
function withHint(
  column: string,
  message: string,
  value: unknown,
  options: RowToRecordOptions,
): string {
  const vocabulary = COLUMN_VOCABULARIES[column];
  if (vocabulary !== undefined && message.startsWith('Invalid option')) {
    const choices = `must be one of ${vocabulary.map((v) => `"${v}"`).join(', ')}`;
    // An empty cell of a column its group requires (`accessCondition.type` beside a URI).
    if (typeof value !== 'string') return `is required here and ${choices}`;
    const near = vocabularySuggestion(vocabulary, value);
    return near !== undefined ? `${choices}; did you mean "${near}"?` : choices;
  }
  if (typeof value !== 'string') return message;
  let suggestion: string | undefined;
  if (DATE_COLUMNS.has(column)) suggestion = edtfSuggestion(value);
  else if (column === 'language') suggestion = languageCodeFor(value);
  else if (column === 'accessCondition.uri') suggestion = rightsUriSuggestion(value);
  else if (column === 'name.role') {
    const term = value.trim();
    const uri = /^https?:\/\/id\.loc\.gov\/vocabulary\/relators\/([a-z]{3})\/?$/i.exec(term)?.[1];
    suggestion =
      uri?.toLowerCase() ??
      (/^[A-Za-z]{3}$/.test(term) && term !== term.toLowerCase()
        ? term.toLowerCase()
        : options.relatorCode?.(term));
  }
  return suggestion !== undefined && suggestion !== value
    ? `${message}; did you mean "${suggestion}"?`
    : message;
}

/** Converts one CSV row (header -> cell) to a validated record. Unknown headers are ignored. */
export function rowToRecord(row: Row, options: RowToRecordOptions = {}): RowResult {
  const issues: CsvIssue[] = [];
  const draft: Record<string, unknown> = {};
  const groups = new Map<string, { column: ProfileColumn; segments: string[] }[]>();

  for (const column of PROFILE_COLUMNS) {
    const cell = (row[column.header] ?? '').trim();
    if (cell === '') continue;
    if (column.group === undefined) {
      setAt(draft, column.keys, cell);
      continue;
    }
    const entries = groups.get(column.group) ?? [];
    entries.push({ column, segments: splitRaw(cell, '|').map((segment) => segment.trim()) });
    groups.set(column.group, entries);
  }

  for (const [group, entries] of groups) {
    const count = Math.max(...entries.map((entry) => entry.segments.length));
    const misaligned = entries.filter((entry) => entry.segments.length !== count);
    for (const entry of misaligned) {
      issues.push({
        column: entry.column.header,
        message:
          `has ${entry.segments.length === 1 ? '1 value (no "|")' : `${String(entry.segments.length)} values separated by "|"`} but other ${group} columns have ` +
          `${count}: give every ${group} column ${count}, leaving a value empty between bars ` +
          `where there is none (as in "a||c")`,
      });
    }
    if (misaligned.length > 0) continue;

    const outer = entries[0]?.column.arrayAt[0] ?? 0;
    const groupKeys = entries[0]?.column.keys.slice(0, outer + 1) ?? [];
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      let item: Record<string, unknown> | string | undefined;
      for (const { column, segments } of entries) {
        const raw = segments[i] ?? '';
        if (raw === '') continue;
        const rest = column.keys.slice(outer + 1);
        const inner = column.arrayAt[1];
        if (rest.length === 0) {
          item = unescapeSegment(raw, '|');
          continue;
        }
        let value: unknown = unescapeSegment(raw, '|');
        if (inner !== undefined) {
          const parts = splitRaw(raw, ';').map((part) => unescapeSegment(part.trim(), '|;'));
          if (parts.some((part) => part === '')) {
            issues.push({
              column: column.header,
              repeat: i + 1,
              message: 'has an empty value between ";"',
            });
          }
          value = parts.filter((part) => part !== '');
        }
        item = typeof item === 'object' ? item : {};
        setAt(item, rest, value);
      }
      if (item === undefined) {
        issues.push({
          column: group,
          repeat: i + 1,
          message: `value ${i + 1} is empty in every ${group} column`,
        });
        continue;
      }
      items.push(item);
    }
    setAt(draft, groupKeys, items);
  }

  if (issues.length > 0) return { ok: false, issues };
  const result = validateRecord(draft);
  if (result.ok) return { ok: true, record: result.record };
  return {
    ok: false,
    issues: result.issues.map((issue) => {
      const location = locate(issue.path);
      return {
        ...location,
        message: withHint(location.column ?? '', issue.message, getAt(draft, issue.path), options),
      };
    }),
  };
}

/** csv-parse's error, with the fields its messages are rebuilt from. */
interface CsvParseError extends Error {
  readonly code?: string;
  /** Records read before the failing one, the header included. */
  readonly records?: number;
}

/**
 * A CSV syntax error in a cataloger's terms: the spreadsheet row and what usually causes it,
 * rather than csv-parse's "Invalid Record Length: expect 37, got 38 on line 4".
 */
function csvSyntaxIssue(error: unknown): CsvIssue {
  const { code, message, records } = error as CsvParseError;
  const row = typeof records === 'number' ? records + 1 : undefined;
  const at = row !== undefined ? { row } : {};
  const lengths = /expect (\d+), got (\d+)/.exec(message);
  if (code === 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH' && lengths !== null) {
    return {
      ...at,
      message:
        `row ${String(row)} has ${lengths[2] ?? '?'} cells but the header row has ${lengths[1] ?? '?'}: ` +
        'a comma outside quotes, or a cell added or deleted, shifts the row',
    };
  }
  if (code === 'CSV_QUOTE_NOT_CLOSED') {
    return {
      ...at,
      message: `a quoted cell starting on row ${String(row)} is never closed: add the missing "`,
    };
  }
  return { ...at, message: `not a valid CSV file: ${message}` };
}

export interface ReadTableOptions {
  /**
   * Non-profile columns the caller handles (e.g. `accession_number`, `file`). Any other header
   * that is not a profile column is an error.
   */
  readonly extraColumns?: readonly string[];
  /** Extra columns that must be present, in addition to `REQUIRED_COLUMNS`. */
  readonly requiredColumns?: readonly string[];
}

export interface TableRow {
  /** Spreadsheet row number (the header is row 1). */
  readonly row: number;
  /** Profile cells as typed (header -> cell, untrimmed). */
  readonly cells: Row;
  /** Cells of the extra columns, trimmed. */
  readonly extras: Readonly<Record<string, string>>;
}

export type TableResult =
  | { readonly ok: true; readonly headers: readonly string[]; readonly rows: readonly TableRow[] }
  | { readonly ok: false; readonly issues: readonly CsvIssue[] };

/**
 * Parses a CSV sheet (RFC 4180, UTF-8, optional BOM) and checks its header row, without
 * converting rows to records. Blank rows are skipped. For callers whose rows are not all
 * complete records (an ingest sheet describes a work only on its first file's row);
 * `readSheet` converts every row.
 */
export function readTable(csv: string, options: ReadTableOptions = {}): TableResult {
  let table: string[][];
  try {
    table = parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: false });
  } catch (error) {
    return { ok: false, issues: [csvSyntaxIssue(error)] };
  }
  const [headerRow, ...dataRows] = table;
  if (headerRow === undefined)
    return { ok: false, issues: [{ row: 1, message: 'the sheet is empty' }] };

  const headers = headerRow.map((header) => header.trim());
  const extras = new Set(options.extraColumns ?? []);
  const issues: CsvIssue[] = [];
  const seen = new Set<string>();
  for (const header of headers) {
    if (seen.has(header)) issues.push({ row: 1, column: header, message: 'duplicate column' });
    seen.add(header);
    if (header === '') issues.push({ row: 1, message: 'a column has no header' });
    else if (!COLUMN_BY_HEADER.has(header) && !extras.has(header)) {
      const near = columnSuggestions(header, [...extras, ...COLUMN_BY_HEADER.keys()]);
      issues.push({
        row: 1,
        column: header,
        message:
          near.length > 0
            ? `not a profile column; did you mean ${quotedChoices(near)}? (headers are case-sensitive)`
            : 'not a profile column',
      });
    }
  }
  for (const required of [...(options.requiredColumns ?? []), ...REQUIRED_COLUMNS]) {
    if (!seen.has(required))
      issues.push({ row: 1, column: required, message: 'required column is missing' });
  }
  if (issues.length > 0) return { ok: false, issues };

  const rows: TableRow[] = [];
  dataRows.forEach((cells, index) => {
    if (cells.every((cell) => cell.trim() === '')) return;
    const row: Record<string, string> = {};
    const extraValues: Record<string, string> = {};
    headers.forEach((header, column) => {
      const cell = cells[column] ?? '';
      if (extras.has(header)) extraValues[header] = cell.trim();
      else row[header] = cell;
    });
    rows.push({ row: index + 2, cells: row, extras: extraValues });
  });
  return { ok: true, headers, rows };
}

export type ReadSheetOptions = Pick<ReadTableOptions, 'extraColumns'>;

export interface SheetRow {
  /** Spreadsheet row number (the header is row 1). */
  readonly row: number;
  readonly result: RowResult;
  readonly extras: Readonly<Record<string, string>>;
}

export type SheetResult =
  | { readonly ok: true; readonly headers: readonly string[]; readonly rows: readonly SheetRow[] }
  | { readonly ok: false; readonly issues: readonly CsvIssue[] };

/** Parses a CSV sheet (RFC 4180, UTF-8, optional BOM) into validated records. */
export function readSheet(csv: string, options: ReadSheetOptions = {}): SheetResult {
  const table = readTable(csv, options);
  if (!table.ok) return table;
  return {
    ok: true,
    headers: table.headers,
    rows: table.rows.map(({ row, cells, extras }) => {
      const result = rowToRecord(cells);
      return {
        row,
        result: result.ok
          ? result
          : { ok: false, issues: result.issues.map((issue) => ({ row, ...issue })) },
        extras,
      };
    }),
  };
}

export interface WriteSheetOptions {
  /** Extra leading columns (e.g. `accession_number`), filled from each row's `extras`. */
  readonly extraColumns?: readonly string[];
  /** Leave out profile columns that are empty for every record (default: keep all). */
  readonly omitEmptyColumns?: boolean;
}

export interface SheetInput {
  readonly record: ModsRecord;
  readonly extras?: Readonly<Record<string, string>>;
}

/**
 * Writes records as CSV (RFC 4180, CRLF). Cells are written as-is; escaping spreadsheet
 * formulas for downloads is the export job's concern (slice S9).
 */
export function writeSheet(rows: readonly SheetInput[], options: WriteSheetOptions = {}): string {
  const data = rows.map((row) => ({ cells: recordToRow(row.record), extras: row.extras ?? {} }));
  const profileHeaders = PROFILE_COLUMNS.map((column) => column.header).filter(
    (header) => options.omitEmptyColumns !== true || data.some((row) => header in row.cells),
  );
  const extraHeaders = options.extraColumns ?? [];
  const table = [
    [...extraHeaders, ...profileHeaders],
    ...data.map((row) => [
      ...extraHeaders.map((header) => row.extras[header] ?? ''),
      ...profileHeaders.map((header) => row.cells[header] ?? ''),
    ]),
  ];
  return stringify(table, { record_delimiter: '\r\n' });
}
