import { PROFILE_COLUMNS, recordToRow, type ModsRecord } from '@cdl/domain';
import type { WorkType } from '@cdl/db';
import { INGEST_COLUMNS as C } from '@cdl/ingest';
import { stringify } from 'csv-stringify/sync';
import { stem } from './values.js';

export type Visibility = 'public' | 'institution' | 'private';
export const VISIBILITIES: readonly Visibility[] = ['public', 'institution', 'private'];

/** One file of a work, as uploaded below the batch's files folder. */
export interface SheetFile {
  readonly filename: string;
  readonly label?: string;
}

export interface SheetWork {
  readonly accession: string;
  readonly record: ModsRecord;
  readonly workType: WorkType;
  readonly behavior?: 'individuals' | 'paged' | 'continuous';
  /** Access files in order. */
  readonly files: readonly SheetFile[];
}

/** The work accession number of a LUNA record: its media file name without the extension. */
export function accessionOf(media: string, prefix = ''): string {
  return `${prefix}${stem(media)}`;
}

const FILE_COLUMNS = [C.workAccessionNumber, C.fileAccessionNumber, C.filename, C.role, C.label];
const WORK_COLUMNS = [C.workType, C.visibility, C.behavior];

/**
 * An ingest sheet (ADR 0023): one access (A) row per file, numbered `<work>-01`, `<work>-02`,
 * ...; the work's MODS profile columns, type, visibility and behavior on its first row only.
 * Profile columns no work uses are left out. RFC 4180 with CRLF, like the domain's sheets.
 */
export function ingestSheet(works: readonly SheetWork[], visibility: Visibility): string {
  const cells = works.map((work) => recordToRow(work.record));
  const profile = PROFILE_COLUMNS.map((column) => column.header).filter((header) =>
    cells.some((row) => header in row),
  );
  const table: string[][] = [[...FILE_COLUMNS, ...WORK_COLUMNS, ...profile]];
  works.forEach((work, w) => {
    work.files.forEach((file, index) => {
      const first = index === 0;
      table.push([
        work.accession,
        `${work.accession}-${String(index + 1).padStart(2, '0')}`,
        file.filename,
        'A',
        file.label ?? '',
        ...(first ? [work.workType, visibility, work.behavior ?? ''] : ['', '', '']),
        ...profile.map((header) => (first ? (cells[w]?.[header] ?? '') : '')),
      ]);
    });
  });
  return stringify(table, { record_delimiter: '\r\n' });
}
