import {
  applyImportChunk,
  failImport,
  finishImport,
  getImport,
  loadRevisionRecords,
  loadWorksForImport,
  recordImportValidation,
  relatorCodeFor,
  type Executor,
  type ImportChange,
  type IngestIssue,
  type ValidatedImportRow,
} from '@cdl/db';
import { PROFILE_COLUMNS, readTable, rowToRecord, validateRecord } from '@cdl/domain';
import { checkTime, JobFailure, type JobDeps } from './export.js';
import { restoreFormula } from './formula.js';
import {
  importSheetKey,
  MAX_IMPORT_ROWS,
  MAX_IMPORT_SHEET_BYTES,
  type JobRequest,
} from './layout.js';
import { SHEET_COLUMNS } from './sheet.js';

/**
 * The CSV metadata re-import (slice S9, ADR 0027). An import sheet is an export sheet, edited:
 * `id` and `version` name the work and the version it was exported at; `accession_number`, when
 * present, must still be the work's; the MODS profile columns (ADR 0012) carry the new record.
 *
 * - **Formula quoting is undone first**: a cell the export prefixed with `'` loses it again.
 * - **Absent columns keep their values**: a top-level profile element (`name`, `subject`, ...)
 *   none of whose columns is in the sheet is taken from the current record, so a sheet may
 *   carry only the columns being edited. An element whose columns are present is replaced as a
 *   whole (an empty cell clears it).
 * - **Concurrent edits are detected per row**: a row whose work has moved past the exported
 *   version is fine if the row is unchanged from that version (the newer edit is kept) or equal
 *   to the current record; otherwise it is a `version-stale` conflict.
 * - **All or nothing before writing**: any invalid row makes the import `invalid` and nothing
 *   changes. Valid changed rows are then written in chunks (`applyImportChunk`).
 */

const C = SHEET_COLUMNS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,9}$/;

/** Works written per transaction. */
const APPLY_CHUNK = 25;

/** JSON with sorted keys: records compare equal whatever order their keys were stored in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** `base` with the top-level elements in `present` replaced by `sheet`'s (or removed). */
function merge(
  base: Record<string, unknown>,
  sheet: Record<string, unknown>,
  present: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    [...new Set([...Object.keys(base), ...present])].flatMap((key) => {
      const value = present.has(key) ? sheet[key] : base[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

function issue(
  row: number,
  code: string,
  message: string,
  column?: string,
  repeat?: number,
): IngestIssue {
  return {
    code,
    message,
    row,
    ...(column !== undefined ? { column } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
  };
}

/** Why the record path of a validation issue is wrong, as a sheet location. */
function columnOf(path: readonly (string | number)[]): { column: string; repeat?: number } {
  const keys = path.filter((key): key is string => typeof key === 'string');
  const index = path.find((key): key is number => typeof key === 'number');
  const column = keys.join('.') || '(record)';
  return index === undefined ? { column } : { column, repeat: index + 1 };
}

export interface CurrentWork {
  readonly id: string;
  readonly accessionNumber: string;
  readonly version: number;
  readonly mods: Record<string, unknown>;
}

export interface SheetDecision {
  /** Problems with the sheet as a whole; any of them makes the import invalid. */
  readonly issues: readonly IngestIssue[];
  readonly rows: readonly ValidatedImportRow[];
  /** The changes to write when there are no issues and no invalid rows. */
  readonly changes: readonly ImportChange[];
}

/** Loads works and earlier revisions for `decideSheet`. */
export interface SheetContext {
  works(ids: readonly string[]): Promise<ReadonlyMap<string, CurrentWork>>;
  revisions(
    pairs: readonly { readonly workId: string; readonly version: number }[],
  ): Promise<ReadonlyMap<string, Record<string, unknown>>>;
}

export function databaseContext(db: Executor): SheetContext {
  return {
    works: (ids) => loadWorksForImport(db, ids),
    revisions: (pairs) => loadRevisionRecords(db, pairs),
  };
}

const sheetInvalid = (message: string, row?: number, column?: string): IngestIssue => ({
  code: 'sheet-invalid',
  message,
  ...(row !== undefined ? { row } : {}),
  ...(column !== undefined ? { column } : {}),
});

/** Decides every row of an import sheet against the current works; changes nothing. */
export async function decideSheet(csv: string, context: SheetContext): Promise<SheetDecision> {
  const table = readTable(csv, {
    extraColumns: Object.values(C),
    requiredColumns: [C.id, C.version],
  });
  if (!table.ok) {
    return {
      issues: table.issues.map(({ row, column, message }) =>
        sheetInvalid(column !== undefined ? `column ${column}: ${message}` : message, row, column),
      ),
      rows: [],
      changes: [],
    };
  }
  if (table.rows.length === 0) {
    return { issues: [sheetInvalid('the sheet has no data rows')], rows: [], changes: [] };
  }
  if (table.rows.length > MAX_IMPORT_ROWS) {
    return {
      issues: [
        {
          code: 'too-many-rows',
          message: `the sheet has ${table.rows.length} rows; split it into imports of at most ${MAX_IMPORT_ROWS}`,
        },
      ],
      rows: [],
      changes: [],
    };
  }
  const profileHeaders = new Set(PROFILE_COLUMNS.map((column) => column.header));
  const present = new Set(
    PROFILE_COLUMNS.filter((column) => table.headers.includes(column.header)).map(
      (column) => column.keys[0] ?? '',
    ),
  );

  // Pass 1: the row's own cells (formula quoting undone) and its id and version.
  const firstRowOf = new Map<string, number>();
  const parsed = table.rows.map(({ row, cells, extras }) => {
    const errors: IngestIssue[] = [];
    const restored = Object.fromEntries(
      Object.entries(cells)
        .filter(([header]) => profileHeaders.has(header))
        .map(([header, cell]) => [header, restoreFormula(cell)]),
    );
    const id = restoreFormula(extras[C.id] ?? '');
    const versionCell = restoreFormula(extras[C.version] ?? '');
    const accession = restoreFormula(extras[C.accessionNumber] ?? '');
    if (id === '') errors.push(issue(row, 'required', 'is required', C.id));
    else if (!UUID.test(id)) errors.push(issue(row, 'invalid-value', 'must be a work id', C.id));
    else {
      const first = firstRowOf.get(id.toLowerCase());
      if (first !== undefined) {
        errors.push(issue(row, 'work-duplicate', `names the same work as row ${first}`, C.id));
      } else firstRowOf.set(id.toLowerCase(), row);
    }
    if (versionCell === '') errors.push(issue(row, 'required', 'is required', C.version));
    else if (!VERSION.test(versionCell)) {
      errors.push(issue(row, 'invalid-value', 'must be a positive whole number', C.version));
    }
    return {
      row,
      cells: restored,
      id: UUID.test(id) ? id.toLowerCase() : undefined,
      version: VERSION.test(versionCell) ? Number(versionCell) : undefined,
      accession,
      errors,
    };
  });

  const works = await context.works(
    parsed.flatMap((r) => (r.id !== undefined && r.errors.length === 0 ? [r.id] : [])),
  );

  // Pass 2: against the works as they are now.
  const decided = parsed.map((r) => {
    const work = r.id !== undefined ? works.get(r.id) : undefined;
    const base = {
      row: r.row,
      workId: work?.id ?? null,
      accessionNumber: work?.accessionNumber ?? (r.accession !== '' ? r.accession : null),
      expectedVersion: r.version ?? null,
    };
    if (r.errors.length > 0) return { ...base, errors: r.errors };
    if (work === undefined || r.version === undefined) {
      return { ...base, errors: [issue(r.row, 'work-missing', 'no work has this id', C.id)] };
    }
    const errors: IngestIssue[] = [];
    if (r.accession !== '' && r.accession !== work.accessionNumber) {
      errors.push(
        issue(
          r.row,
          'accession-mismatch',
          `is ${work.accessionNumber} for this work; change accession numbers in the work editor`,
          C.accessionNumber,
        ),
      );
    }
    const record = rowToRecord(r.cells, { relatorCode: relatorCodeFor });
    if (!record.ok) {
      for (const problem of record.issues) {
        errors.push(
          issue(r.row, 'metadata-invalid', problem.message, problem.column, problem.repeat),
        );
      }
      return { ...base, errors };
    }
    const merged = merge(work.mods, record.record, present);
    const valid = validateRecord(merged);
    if (!valid.ok) {
      for (const problem of valid.issues) {
        const { column, repeat } = columnOf(problem.path);
        errors.push(issue(r.row, 'metadata-invalid', problem.message, column, repeat));
      }
      return { ...base, errors };
    }
    return { ...base, errors, record: valid.record, sheetRecord: record.record, work };
  });

  // Rows whose work moved on since the export: compare with the exported version's record.
  const stale = decided.flatMap((d) =>
    'work' in d && d.errors.length === 0 && d.work.version !== d.expectedVersion
      ? [{ workId: d.work.id, version: d.expectedVersion ?? 0 }]
      : [],
  );
  const exported: ReadonlyMap<string, Record<string, unknown>> = stale.length > 0
    ? await context.revisions(stale)
    : new Map();

  const rows: ValidatedImportRow[] = [];
  const changes: ImportChange[] = [];
  for (const d of decided) {
    const { errors } = d;
    if (!('work' in d) || errors.length > 0) {
      rows.push({ ...d, status: 'invalid', errors });
      continue;
    }
    const current = canonicalJson(d.work.mods);
    const next = canonicalJson(d.record);
    const unchanged = { ...d, status: 'unchanged' as const, errors: [] };
    if (next === current) {
      rows.push(unchanged);
      continue;
    }
    if (d.work.version !== d.expectedVersion) {
      const before = exported.get(`${d.work.id}@${String(d.expectedVersion)}`);
      const untouched =
        before !== undefined &&
        canonicalJson(merge(before, d.sheetRecord, present)) === canonicalJson(before);
      if (untouched) rows.push(unchanged);
      else {
        rows.push({
          ...d,
          status: 'invalid',
          errors: [
            issue(
              d.row,
              'version-stale',
              `the work was changed (it is at version ${d.work.version}) after this sheet was ` +
                'exported, and this row changes it too; export again and redo the edit',
              C.version,
            ),
          ],
        });
      }
      continue;
    }
    rows.push({ ...d, status: 'valid', errors: [] });
    changes.push({
      row: d.row,
      workId: d.work.id,
      expectedVersion: d.work.version,
      mods: d.record,
    });
  }
  return {
    issues: [],
    rows: rows.map(({ row, status, workId, accessionNumber, expectedVersion, errors }) => ({
      row,
      status,
      workId,
      accessionNumber,
      expectedVersion,
      errors,
    })),
    changes,
  };
}

/** Reads the sheet, refusing a missing, oversized or non-UTF-8 one with a sheet issue. */
async function readImportSheet(
  deps: JobDeps,
  key: string,
): Promise<{ csv: string } | { issue: IngestIssue }> {
  const size = await deps.storage.sheetSize(key);
  if (size === undefined) {
    return { issue: { code: 'sheet-missing', message: 'the sheet was not uploaded' } };
  }
  if (size > MAX_IMPORT_SHEET_BYTES) {
    return {
      issue: {
        code: 'sheet-too-large',
        message: `the sheet is ${size} bytes; at most ${MAX_IMPORT_SHEET_BYTES} are allowed`,
      },
    };
  }
  const bytes = await deps.storage.readSheet(key);
  try {
    return { csv: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return {
      issue: {
        code: 'sheet-unreadable',
        message: 'the sheet is not UTF-8 text; save it as CSV UTF-8',
      },
    };
  }
}

export interface ImportOutcome {
  readonly status: string;
}

export async function runImport(deps: JobDeps, request: JobRequest): Promise<ImportOutcome> {
  const { db, logger } = deps;
  const current = await getImport(db, request.id);
  if (current?.status !== 'validating' || current.version !== request.version) {
    logger.info('Import is not waiting for this run; nothing to do', { ...request });
    return { status: 'skipped' };
  }
  const actor = { username: current.startedBy ?? current.createdBy ?? 'metadata-import' };
  let version = request.version;
  try {
    const sheet = await readImportSheet(deps, importSheetKey(request.id));
    const decision =
      'issue' in sheet
        ? { issues: [sheet.issue], rows: [], changes: [] }
        : await decideSheet(sheet.csv, databaseContext(db));
    checkTime(deps, 'import');
    const recorded = await recordImportValidation(db, request.id, version, decision);
    if (!recorded) return { status: 'skipped' };
    version = recorded.version;
    if (recorded.status === 'invalid') {
      logger.info('Import is invalid; nothing changed', {
        importId: request.id,
        issues: decision.issues.length,
        invalidRows: recorded.errorCount,
      });
      return { status: 'invalid' };
    }
    for (let start = 0; start < decision.changes.length; start += APPLY_CHUNK) {
      checkTime(deps, 'import');
      const applied = await applyImportChunk(
        db,
        request.id,
        version,
        decision.changes.slice(start, start + APPLY_CHUNK),
        actor,
      );
      if (!applied) throw new JobFailure('the import was stopped');
    }
    const finished = await finishImport(db, request.id, version);
    logger.info('Import finished', {
      importId: request.id,
      status: finished?.status,
      updated: finished?.updatedCount,
    });
    return { status: finished?.status ?? 'skipped' };
  } catch (error) {
    const expected = error instanceof JobFailure;
    await failImport(
      db,
      request.id,
      expected ? error.message : 'the import failed unexpectedly; the error has been logged',
    );
    if (!expected) throw error;
    logger.warn('Import failed', { importId: request.id, reason: error.message });
    return { status: 'failed' };
  }
}
