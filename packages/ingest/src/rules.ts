import {
  FILE_SET_ROLES,
  relatorCodeFor,
  VISIBILITIES,
  WORK_BEHAVIORS,
  WORK_TYPES,
  type AccessionConflicts,
  type FileSetRole,
  type IngestIssue,
  type IngestRowData,
  type IngestWork,
  type ValidatedRow,
  type WorkType,
} from '@cdl/db';
import { PROFILE_COLUMNS, rowToRecord, vocabularySuggestion, type TableRow } from '@cdl/domain';
import { isLanguageTag } from '@cdl/iiif-image/pairtree';
import { CAPTIONED_WORK_TYPES, DEFAULT_CAPTIONS_LANGUAGE, MAX_CAPTIONS_BYTES } from './captions.js';
import { uploadPathProblem } from './layout.js';
import { DEFAULT_INGESTIBLE_WORK_TYPES, mimeRoleProblem, withArticle } from './media.js';
import type { SniffedType } from './mime.js';
import { INGEST_COLUMNS as C, REQUIRED_INGEST_COLUMNS, WORK_COLUMNS } from './sheet.js';
import type { StoredObject } from './storage.js';

/**
 * The validation rules for ingest sheet rows (build plan §6.13 S5a: headers, files exist,
 * MIME per role, accession numbers unique; ADR 0023). Each rule has a stable `code` and
 * reports problems on the row it is about; a batch is valid only when no rule fires anywhere.
 * The rules are pure: what they know about S3 and the database arrives as `ValidationFacts`.
 */

/** What the rules know about the world outside the sheet. */
export interface ValidationFacts {
  /** Every uploaded file of the batch, by its path below the batch's files prefix. */
  readonly files: ReadonlyMap<string, StoredObject>;
  /** Sniffed media types of the non-empty files the sheet refers to, by path. */
  readonly types: ReadonlyMap<string, SniffedType>;
  /** Whether each non-empty caption file the sheet names starts like WebVTT, by path. */
  readonly webvtt?: ReadonlyMap<string, boolean>;
  readonly conflicts: AccessionConflicts;
  /** Work types the stage ingests (`CDL_INGESTIBLE_WORK_TYPES`); images only when absent. */
  readonly ingestibleWorkTypes?: readonly WorkType[];
}

/** The rows of one work, in sheet order; the first one describes it. */
interface WorkRows {
  readonly accessionNumber: string;
  readonly rows: readonly TableRow[];
}

export interface RowContext {
  readonly row: TableRow;
  /** A trimmed ingest-sheet cell (`''` when empty). */
  value(column: string): string;
  /** The row's work, when it names one. */
  readonly work: WorkRows | undefined;
  /** Whether this row is its work's first row, which describes the work. */
  readonly describes: boolean;
  /** The work's type as its first row gives it (`image` when absent or invalid). */
  readonly workType: WorkType;
  /** The first earlier row with the same file accession number or filename. */
  readonly earlierWithFileAccession: number | undefined;
  readonly earlierWithFilename: number | undefined;
  readonly facts: ValidationFacts;
}

export interface Finding {
  readonly message: string;
  readonly column?: string;
  readonly repeat?: number;
}

export interface Rule {
  readonly code: string;
  readonly summary: string;
  check(context: RowContext): readonly Finding[];
}

const MAX_ACCESSION_LENGTH = 200;
const MAX_LABEL_LENGTH = 500;

const PROFILE_HEADERS = PROFILE_COLUMNS.map((column) => column.header);

function lineProblem(value: string, max: number): string | undefined {
  if (/[\r\n]/.test(value)) return 'must be a single line';
  if (value.length > max) return `must be at most ${max} characters`;
  return undefined;
}

function oneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function list(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(', ');
}

/** `must be one of …`, and the value meant when `value` differs only in case or spacing. */
function oneOfProblem(values: readonly string[], value: string): string {
  const near = vocabularySuggestion(values, value);
  return `must be one of ${list(values)}${near !== undefined ? `; did you mean "${near}"?` : ''}`;
}

/** Hints the profile cannot give itself: relator codes come from the coded terms (ADR 0056). */
const ROW_OPTIONS = { relatorCode: relatorCodeFor };

const ingestibleOf = (facts: ValidationFacts) =>
  facts.ingestibleWorkTypes ?? DEFAULT_INGESTIBLE_WORK_TYPES;

const has = (set: ReadonlySet<string>, value: string) => value !== '' && set.has(value);

/** The rules in the order their problems are reported. */
export const RULES: readonly Rule[] = [
  {
    code: 'required',
    summary: 'Work and file accession numbers, filename and role are filled in.',
    check: (c) =>
      REQUIRED_INGEST_COLUMNS.filter((column) => c.value(column) === '').map((column) => ({
        column,
        message: 'is required',
      })),
  },
  {
    code: 'invalid-value',
    summary:
      'Accession numbers and labels are single lines of bounded length; role is A or P; ' +
      'work_type, visibility and behavior use their vocabularies.',
    check: (c) => {
      const findings: Finding[] = [];
      const check = (column: string, problem: string | undefined) => {
        if (c.value(column) !== '' && problem !== undefined) {
          findings.push({ column, message: problem });
        }
      };
      for (const column of [C.workAccessionNumber, C.fileAccessionNumber]) {
        check(column, lineProblem(c.value(column), MAX_ACCESSION_LENGTH));
      }
      check(C.label, lineProblem(c.value(C.label), MAX_LABEL_LENGTH));
      const role = c.value(C.role);
      check(
        C.role,
        oneOf(FILE_SET_ROLES, role)
          ? undefined
          : `must be A (access copy, shown to users) or P (preservation copy, kept only)${
              oneOf(FILE_SET_ROLES, role.toUpperCase())
                ? `; did you mean "${role.toUpperCase()}"?`
                : ''
            }`,
      );
      if (c.describes) {
        for (const [column, values] of [
          [C.workType, WORK_TYPES],
          [C.visibility, VISIBILITIES],
          [C.behavior, WORK_BEHAVIORS],
        ] as const) {
          check(
            column,
            oneOf(values, c.value(column)) ? undefined : oneOfProblem(values, c.value(column)),
          );
        }
      }
      return findings;
    },
  },
  {
    code: 'work-columns-repeated',
    summary: "Only a work's first row describes it; its other rows leave the work columns empty.",
    check: (c) => {
      const first = c.work?.rows[0];
      if (c.describes || first === undefined) return [];
      return [...PROFILE_HEADERS, ...WORK_COLUMNS]
        .filter((column) => (c.row.cells[column] ?? c.row.extras[column] ?? '').trim() !== '')
        .map((column) => ({
          column,
          message: `work ${c.work?.accessionNumber} is described on row ${first.row}; leave this column empty on its other rows`,
        }));
    },
  },
  {
    code: 'metadata-invalid',
    summary: "The work's first row is a valid record of the MODS profile.",
    check: (c) => {
      if (!c.describes) return [];
      const result = rowToRecord(c.row.cells, ROW_OPTIONS);
      return result.ok
        ? []
        : result.issues.map(({ column, repeat, message }) => ({
            message,
            ...(column !== undefined ? { column } : {}),
            ...(repeat !== undefined ? { repeat } : {}),
          }));
    },
  },
  {
    code: 'work-type-unsupported',
    summary: 'The stage ingests works of this type (images; S16 adds video, audio and PDFs).',
    check: (c) => {
      const ingestible = ingestibleOf(c.facts);
      return c.describes &&
        oneOf(WORK_TYPES, c.value(C.workType)) &&
        !ingestible.includes(c.workType)
        ? [
            {
              column: C.workType,
              message: `${c.workType} works cannot be ingested yet; only ${list(ingestible)}`,
            },
          ]
        : [];
    },
  },
  {
    code: 'work-exists',
    summary: 'The work accession number does not belong to an existing work.',
    check: (c) =>
      c.describes && has(c.facts.conflicts.existingWorks, c.value(C.workAccessionNumber))
        ? [{ column: C.workAccessionNumber, message: 'a work with this accession number exists' }]
        : [],
  },
  {
    code: 'work-reserved',
    summary: 'No other approved batch is about to create the same work.',
    check: (c) =>
      c.describes && has(c.facts.conflicts.reservedWorks, c.value(C.workAccessionNumber))
        ? [
            {
              column: C.workAccessionNumber,
              message: 'another approved batch is creating a work with this accession number',
            },
          ]
        : [],
  },
  {
    code: 'work-without-access-file',
    summary: 'Every work has at least one access (A) file.',
    check: (c) =>
      c.describes && c.work !== undefined && !c.work.rows.some((row) => row.extras[C.role] === 'A')
        ? [
            {
              column: C.role,
              message: `work ${c.work.accessionNumber} has no access (A) file to show`,
            },
          ]
        : [],
  },
  {
    code: 'file-accession-duplicate',
    summary: 'File accession numbers are unique within the sheet.',
    check: (c) =>
      c.earlierWithFileAccession !== undefined
        ? [
            {
              column: C.fileAccessionNumber,
              message: `is also used on row ${c.earlierWithFileAccession}`,
            },
          ]
        : [],
  },
  {
    code: 'file-accession-exists',
    summary: 'The file accession number does not belong to an existing file set.',
    check: (c) =>
      has(c.facts.conflicts.existingFileSets, c.value(C.fileAccessionNumber))
        ? [
            {
              column: C.fileAccessionNumber,
              message: 'a file set with this accession number exists',
            },
          ]
        : [],
  },
  {
    code: 'file-accession-reserved',
    summary: 'No other approved batch is about to create the same file set.',
    check: (c) =>
      has(c.facts.conflicts.reservedFileSets, c.value(C.fileAccessionNumber))
        ? [
            {
              column: C.fileAccessionNumber,
              message: 'another approved batch is creating a file set with this accession number',
            },
          ]
        : [],
  },
  {
    code: 'path-invalid',
    summary: 'The filename is a safe relative path.',
    check: (c) => {
      const problem =
        c.value(C.filename) !== '' ? uploadPathProblem(c.value(C.filename)) : undefined;
      return problem !== undefined ? [{ column: C.filename, message: problem }] : [];
    },
  },
  {
    code: 'file-duplicate',
    summary: 'Each file is used by one row only.',
    check: (c) =>
      c.earlierWithFilename !== undefined
        ? [{ column: C.filename, message: `is also used on row ${c.earlierWithFilename}` }]
        : [],
  },
  {
    code: 'file-missing',
    summary: 'The file was uploaded to the batch.',
    check: (c) => {
      const path = c.value(C.filename);
      if (path === '' || uploadPathProblem(path) !== undefined || c.facts.files.has(path)) {
        return [];
      }
      const lower = path.toLowerCase();
      const similar = [...c.facts.files.keys()].find((key) => key.toLowerCase() === lower);
      return [
        {
          column: C.filename,
          message:
            similar !== undefined
              ? `was not uploaded; did you mean "${similar}"? (names are case-sensitive)`
              : 'was not uploaded to this batch',
        },
      ];
    },
  },
  {
    code: 'file-empty',
    summary: 'The file is not empty.',
    check: (c) =>
      c.facts.files.get(c.value(C.filename))?.size === 0
        ? [{ column: C.filename, message: 'is empty (0 bytes)' }]
        : [],
  },
  {
    code: 'mime-not-allowed',
    summary:
      "The file's content suits its role and work type (access files of image works are images).",
    check: (c) => {
      const type = c.facts.types.get(c.value(C.filename));
      const role = c.value(C.role);
      if (type === undefined || !oneOf(FILE_SET_ROLES, role)) return [];
      // A work type the stage does not ingest is reported once, by work-type-unsupported.
      if (!ingestibleOf(c.facts).includes(c.workType)) return [];
      const problem = mimeRoleProblem(type, role, c.workType);
      return problem !== undefined ? [{ column: C.filename, message: problem }] : [];
    },
  },
  {
    code: 'captions-not-allowed',
    summary: 'Only access (A) files of video and audio works have caption files.',
    check: (c) => {
      const findings: Finding[] = [];
      const captioned = c.value(C.role) === 'A' && CAPTIONED_WORK_TYPES.includes(c.workType);
      if (c.value(C.captions) !== '' && !captioned) {
        findings.push({
          column: C.captions,
          message: `only access (A) files of video and audio works have caption files, not a ${c.value(C.role) === 'A' ? `file of ${withArticle(c.workType)} work` : 'preservation (P) file'}`,
        });
      }
      if (c.value(C.captionsLanguage) !== '' && c.value(C.captions) === '') {
        findings.push({
          column: C.captionsLanguage,
          message: 'is the language of a caption file; fill in captions or leave it empty',
        });
      }
      return findings;
    },
  },
  {
    code: 'captions-invalid',
    summary:
      'A caption file is an uploaded WebVTT file (at most 10 MiB) and its language a BCP 47 ' +
      'tag such as en or es-419.',
    check: (c) => {
      const findings: Finding[] = [];
      const language = c.value(C.captionsLanguage);
      if (language !== '' && !isLanguageTag(language)) {
        findings.push({
          column: C.captionsLanguage,
          message: 'must be a language tag such as en, fr or es-419',
        });
      }
      const path = c.value(C.captions);
      if (path === '') return findings;
      const problem = uploadPathProblem(path);
      const object = c.facts.files.get(path);
      const message =
        problem ??
        (object === undefined
          ? 'was not uploaded to this batch'
          : object.size === 0
            ? 'is empty (0 bytes)'
            : object.size > MAX_CAPTIONS_BYTES
              ? `is ${object.size} bytes; caption files may have at most ${MAX_CAPTIONS_BYTES}`
              : c.facts.webvtt?.get(path) !== true
                ? 'is not a WebVTT file (its first line must be WEBVTT)'
                : undefined);
      if (message !== undefined) findings.push({ column: C.captions, message });
      return findings;
    },
  },
];

/** Free-text columns whose cells are split at `|` into several values, and what they become. */
const FREE_TEXT: readonly {
  readonly column: string;
  readonly values: string;
  readonly unless?: string;
}[] = [
  { column: 'abstract', values: 'abstracts' },
  // Notes with their own types split on purpose: note.type then carries a "|" too.
  { column: 'note.value', values: 'notes', unless: 'note.type' },
  { column: 'physicalDescription.note', values: 'physical description notes' },
];

/** How many values a cell splits into at unescaped `|` (as `rowToRecord` splits it). */
function segmentCount(cell: string): number {
  let count = 1;
  for (let i = 0; i < cell.length; i++) {
    if (cell[i] === '\\') i += 1;
    else if (cell[i] === '|') count += 1;
  }
  return count;
}

/**
 * Warnings: rows that are valid but may not say what was meant. They never make a row invalid
 * (ADR 0056); they are kept with the row (`data.warnings`) and shown with its problems.
 */
export const WARNINGS: readonly Rule[] = [
  {
    code: 'free-text-split',
    summary:
      'An abstract or note with a "|" becomes several abstracts or notes; "\\|" keeps it in the text.',
    check: (c) => {
      if (!c.describes) return [];
      const cell = (column: string) => (c.row.cells[column] ?? '').trim();
      return FREE_TEXT.flatMap(({ column, values, unless }) => {
        const count = segmentCount(cell(column));
        if (count < 2 || (unless !== undefined && segmentCount(cell(unless)) > 1)) return [];
        return [
          {
            column,
            message: `is split at "|" into ${String(count)} ${values}; if the "|" belongs to the text, write "\\|" instead`,
          },
        ];
      });
    },
  },
];

function cellsOf(row: TableRow): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const [header, value] of [...Object.entries(row.extras), ...Object.entries(row.cells)]) {
    const trimmed = value.trim();
    if (trimmed !== '') cells[header] = trimmed;
  }
  return cells;
}

function workOf(row: TableRow, value: (column: string) => string): IngestWork | undefined {
  const record = rowToRecord(row.cells, ROW_OPTIONS);
  const workType = value(C.workType) || 'image';
  const visibility = value(C.visibility) || 'private';
  const behavior = value(C.behavior) || null;
  if (
    !record.ok ||
    !oneOf(WORK_TYPES, workType) ||
    !oneOf(VISIBILITIES, visibility) ||
    (behavior !== null && !oneOf(WORK_BEHAVIORS, behavior))
  ) {
    return undefined;
  }
  return { workType, visibility, behavior, mods: record.record };
}

/** Applies every rule to every row; a row is valid when no rule reports a problem. */
export function validateRows(rows: readonly TableRow[], facts: ValidationFacts): ValidatedRow[] {
  const works = new Map<string, TableRow[]>();
  for (const row of rows) {
    const accession = row.extras[C.workAccessionNumber] ?? '';
    if (accession !== '') works.set(accession, [...(works.get(accession) ?? []), row]);
  }
  const firstWithFileAccession = new Map<string, number>();
  const firstWithFilename = new Map<string, number>();

  return rows.map((row) => {
    const value = (column: string) => row.extras[column] ?? '';
    const accession = value(C.workAccessionNumber);
    const workRows = works.get(accession);
    const work =
      workRows !== undefined ? { accessionNumber: accession, rows: workRows } : undefined;
    const first = workRows?.[0];
    const describes = first === undefined || first === row;
    const declaredType = first?.extras[C.workType] ?? '';
    const earlier = (map: Map<string, number>, key: string) => {
      if (key === '') return undefined;
      const seen = map.get(key);
      if (seen === undefined) map.set(key, row.row);
      return seen;
    };
    const context: RowContext = {
      row,
      value,
      work,
      describes,
      workType: oneOf(WORK_TYPES, declaredType) ? declaredType : 'image',
      earlierWithFileAccession: earlier(firstWithFileAccession, value(C.fileAccessionNumber)),
      earlierWithFilename: earlier(firstWithFilename, value(C.filename)),
      facts,
    };

    const issuesOf = (rules: readonly Rule[]): IngestIssue[] =>
      rules.flatMap((rule) =>
        rule.check(context).map((finding) => ({ code: rule.code, row: row.row, ...finding })),
      );
    const errors = issuesOf(RULES);
    const warnings = issuesOf(WARNINGS);

    const role = value(C.role);
    const filename = value(C.filename);
    const object = facts.files.get(filename);
    const type = facts.types.get(filename);
    const describedWork = describes && work !== undefined ? workOf(row, value) : undefined;
    const captionsFile = value(C.captions) !== '' ? facts.files.get(value(C.captions)) : undefined;
    const data: IngestRowData = {
      cells: cellsOf(row),
      ...(accession !== '' ? { workAccessionNumber: accession } : {}),
      ...(value(C.fileAccessionNumber) !== ''
        ? { fileAccessionNumber: value(C.fileAccessionNumber) }
        : {}),
      ...(filename !== '' ? { filename } : {}),
      ...(oneOf<FileSetRole>(FILE_SET_ROLES, role) ? { role } : {}),
      ...(value(C.label) !== '' ? { label: value(C.label) } : {}),
      ...(first !== undefined ? { workRow: first.row } : {}),
      ...(describedWork !== undefined ? { work: describedWork } : {}),
      ...(object !== undefined && type !== undefined
        ? { file: { ...object, mime: type.mime } }
        : {}),
      ...(captionsFile !== undefined
        ? {
            captions: {
              ...captionsFile,
              language: value(C.captionsLanguage) || DEFAULT_CAPTIONS_LANGUAGE,
            },
          }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    return { row: row.row, status: errors.length === 0 ? 'valid' : 'invalid', data, errors };
  });
}
