import type { IngestIssue } from '@cdl/db';
import { readTable, type TableRow } from '@cdl/domain';
import { MAX_SHEET_ROWS } from './layout.js';

/**
 * The ingest sheet (ADR 0023): a CSV with **one row per file**. Rows with the same
 * `work_accession_number` form one work, in sheet order. The work is described once, on its
 * first row, by the MODS profile columns of ADR 0012 (`titleInfo.title`, `name.namePart`, ...)
 * plus `work_type`, `visibility` and `behavior`; its other rows leave those columns empty. An
 * access row of a video or audio work may name a caption file (`captions`, `captions_language`).
 */

export const INGEST_COLUMNS = {
  workAccessionNumber: 'work_accession_number',
  fileAccessionNumber: 'file_accession_number',
  filename: 'filename',
  role: 'role',
  label: 'label',
  workType: 'work_type',
  visibility: 'visibility',
  behavior: 'behavior',
  /** A WebVTT file of the batch: the caption track of a video or audio access file (S16b). */
  captions: 'captions',
  /** The caption track's BCP 47 language (`en` when empty). */
  captionsLanguage: 'captions_language',
} as const;

const C = INGEST_COLUMNS;

/** Columns every sheet must have (besides the profile's `titleInfo.title`). */
export const REQUIRED_INGEST_COLUMNS: readonly string[] = [
  C.workAccessionNumber,
  C.fileAccessionNumber,
  C.filename,
  C.role,
];

/** Non-profile columns that describe the work: like the profile columns, first row only. */
export const WORK_COLUMNS: readonly string[] = [C.workType, C.visibility, C.behavior];

export type SheetRows = readonly TableRow[];

export type IngestSheetResult =
  | { readonly ok: true; readonly rows: SheetRows }
  | { readonly ok: false; readonly issues: readonly IngestIssue[] };

/** Parses an ingest sheet and checks its columns and size; rows are checked by the rules. */
export function readIngestSheet(csv: string): IngestSheetResult {
  const table = readTable(csv, {
    extraColumns: Object.values(INGEST_COLUMNS),
    requiredColumns: REQUIRED_INGEST_COLUMNS,
  });
  if (!table.ok) {
    return {
      ok: false,
      issues: table.issues.map(({ row, column, message }) => ({
        code: 'sheet-invalid',
        message: column !== undefined ? `column ${column}: ${message}` : message,
        ...(row !== undefined ? { row } : {}),
        ...(column !== undefined ? { column } : {}),
      })),
    };
  }
  if (table.rows.length === 0) {
    return {
      ok: false,
      issues: [{ code: 'sheet-invalid', message: 'the sheet has no data rows' }],
    };
  }
  if (table.rows.length > MAX_SHEET_ROWS) {
    return {
      ok: false,
      issues: [
        {
          code: 'too-many-rows',
          message: `the sheet has ${table.rows.length} rows; split it into batches of at most ${MAX_SHEET_ROWS}`,
        },
      ],
    };
  }
  return { ok: true, rows: table.rows };
}
