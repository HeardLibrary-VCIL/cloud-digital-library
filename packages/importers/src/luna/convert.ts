import {
  DIGITAL_ORIGIN,
  formatPath,
  isRightsUri,
  validateRecord,
  type AccessCondition,
  type Identifier,
  type ModsRecord,
  type Name,
  type Note,
  type Subject,
  type Term,
  type TitleInfo,
  type Url,
} from '@cdl/domain';
import type { LunaExport, LunaRow } from './export.js';
import type { LunaSchema, Rule } from './mapping.js';
import {
  clean,
  isHttpUri,
  normalizeRightsUri,
  repairMojibake,
  rightsUriOf,
  stem,
  toAuthority,
  toEdtf,
  toLanguage,
  toMediaType,
  toRelator,
  toTerm,
  toTypeOfResource,
  type Authority,
} from './values.js';

/** One occurrence of a rule's field group in an export: role -> header. */
interface Occurrence {
  readonly rule: Rule;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ColumnUse {
  readonly header: string;
  /** Rows with a value in this column. */
  readonly filled: number;
  /** Up to three distinct values. */
  readonly examples: readonly string[];
}

export interface MappedColumn extends ColumnUse {
  readonly target: string;
}

export interface SkippedColumn extends ColumnUse {
  readonly reason: string;
}

/** A value the converter could not map, aggregated by message. */
export interface ValueWarning {
  readonly message: string;
  readonly count: number;
  /** Up to five occurrences: spreadsheet row, header, value. */
  readonly examples: readonly { row: number; header: string; value: string }[];
}

export interface ConvertedRecord {
  readonly row: number;
  /** The LUNA media file name (`lnexp_MEDIAFILENAME`). */
  readonly media: string;
  readonly recordId: string | undefined;
  readonly label: string | undefined;
  readonly record: ModsRecord;
}

export interface FailedRecord {
  readonly row: number;
  readonly media: string;
  readonly issues: readonly string[];
}

export interface ConversionReport {
  readonly schema: string;
  readonly rows: number;
  readonly converted: number;
  readonly failed: readonly FailedRecord[];
  readonly mapped: readonly MappedColumn[];
  readonly skipped: readonly SkippedColumn[];
  /** Columns no rule of the schema claims: their values are not in the records. */
  readonly unmapped: readonly ColumnUse[];
  readonly warnings: readonly ValueWarning[];
}

export interface Conversion {
  readonly records: readonly ConvertedRecord[];
  readonly report: ConversionReport;
}

/** Matches every header against the schema's rules; throws if two rules claim one header. */
function occurrencesOf(schema: LunaSchema, headers: readonly string[]) {
  const claimedBy = new Map<string, Rule>();
  const occurrences: Occurrence[] = [];
  for (const rule of schema.rules) {
    const groups = new Map<string, { order: number[]; headers: Record<string, string> }>();
    for (const [role, pattern] of Object.entries(rule.columns)) {
      for (const header of headers) {
        let key: string;
        let order: number[];
        if (typeof pattern === 'string') {
          if (header !== pattern) continue;
          key = '';
          order = [];
        } else {
          const match = pattern.exec(header);
          if (match === null) continue;
          const named = Object.entries(match.groups ?? {}).sort(([a], [b]) => a.localeCompare(b));
          key = JSON.stringify(named);
          order = named.map(([, value]) => Number(value));
        }
        const other = claimedBy.get(header);
        if (other !== undefined && other !== rule) {
          throw new Error(
            `schema ${schema.id}: "${header}" matches two rules (${other.target}, ${rule.target})`,
          );
        }
        claimedBy.set(header, rule);
        const group = groups.get(key) ?? { order, headers: {} };
        group.headers[role] = header;
        groups.set(key, group);
      }
    }
    const sorted = [...groups.values()].sort((a, b) => {
      for (let i = 0; i < Math.max(a.order.length, b.order.length); i += 1) {
        const d = (a.order[i] ?? 0) - (b.order[i] ?? 0);
        if (d !== 0) return d;
      }
      return 0;
    });
    for (const group of sorted) occurrences.push({ rule, headers: group.headers });
  }
  return { occurrences, claimedBy };
}

/** The record being assembled from one row. */
class Draft {
  titles: TitleInfo[] = [];
  names: Name[] = [];
  types: NonNullable<ModsRecord['typeOfResource']>[number][] = [];
  genres: Term[] = [];
  subjects: Subject[] = [];
  dateCreated: string | undefined;
  places: string[] = [];
  publishers: string[] = [];
  extents: string[] = [];
  forms: Term[] = [];
  mediaTypes: string[] = [];
  digitalOrigin: (typeof DIGITAL_ORIGIN)[number] | undefined;
  physicalNotes: string[] = [];
  abstracts: string[] = [];
  notes: Note[] = [];
  languages: string[] = [];
  identifiers: Identifier[] = [];
  hosts: string[] = [];
  physicalLocation: string | undefined;
  shelfLocator: string | undefined;
  urls: Url[] = [];
  rights: AccessCondition[] = [];
  media: string | undefined;
  label: string | undefined;
  recordId: string | undefined;

  record(): ModsRecord {
    const some = <T>(values: readonly T[]): T[] | undefined => {
      const seen = new Set<string>();
      const unique = values.filter((value) => {
        const key = JSON.stringify(value);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return unique.length > 0 ? unique : undefined;
    };
    const object = <T extends object>(value: T): T | undefined =>
      Object.values(value).some((v) => v !== undefined) ? value : undefined;
    const record: Record<string, unknown> = {
      titleInfo: this.titles,
      name: some(mergeNames(this.names)),
      typeOfResource: some(this.types),
      genre: some(this.genres),
      originInfo: object(
        prune({
          dateCreated: this.dateCreated,
          place: some(this.places),
          publisher: some(this.publishers),
        }),
      ),
      language: some(this.languages),
      physicalDescription: object(
        prune({
          extent: some(this.extents),
          form: some(this.forms),
          internetMediaType: some(this.mediaTypes),
          digitalOrigin: this.digitalOrigin,
          note: some(this.physicalNotes),
        }),
      ),
      abstract: some(this.abstracts),
      note: some(this.notes),
      subject: some(this.subjects),
      relatedItem: some(this.hosts.map((title) => ({ type: 'host' as const, title }))),
      identifier: some(this.identifiers),
      location: object(
        prune({
          physicalLocation: this.physicalLocation,
          shelfLocator: this.shelfLocator,
          url: some(this.urls),
        }),
      ),
      accessCondition: some(this.rights),
    };
    return prune(record) as ModsRecord;
  }
}

function prune<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** One name per person: the same name, type and authority with their roles together. */
function mergeNames(names: readonly Name[]): Name[] {
  const merged = new Map<string, Name>();
  for (const name of names) {
    const key = JSON.stringify([name.namePart, name.type, name.authority, name.valueURI]);
    const known = merged.get(key);
    if (known === undefined) {
      merged.set(key, name);
      continue;
    }
    const roles = [...new Set([...(known.role ?? []), ...(name.role ?? [])])];
    merged.set(key, { ...known, ...(roles.length > 0 ? { role: roles } : {}) });
  }
  return [...merged.values()];
}

const NAME_TYPES = new Set(['personal', 'corporate', 'conference', 'family']);
/** PBCore description types that hold notes, by how LUNA spells them. */
const DESCRIPTION_NOTE_TYPES: Readonly<Record<string, string>> = {
  timecode: 'timecode',
  segmentsequence: 'segment sequence',
  'segment sequence': 'segment sequence',
};
/** Cataloger initials in PBCore annotations: `sh`, `NLB`, `NLB / JZ`, `JZ -- 25 June 2015`. */
const INITIALS =
  /^[A-Za-z]{1,4}(?:\s*(?:\/|--|-)\s*[A-Za-z]{1,4})*(?:\s*--\s*\d{1,2} [A-Z][a-z]+ \d{4})?$/;
const OLD_FILE_NAME = /^Old ID\/File name:\s*(\S.*)$/;

type Warn = (header: string, message: string, value: string) => void;

/** Applies one occurrence's cells (role -> cleaned value, non-empty only) to the draft. */
function apply(
  draft: Draft,
  occurrence: Occurrence,
  cells: Record<string, string>,
  warn: Warn,
): void {
  const { rule, headers } = occurrence;
  const header = (role: string) => headers[role] ?? role;
  const value = cells['value'];
  const authority = (role: string): Authority => {
    const cell = cells[role];
    if (cell === undefined) return {};
    const parsed = toAuthority(cell);
    if (parsed === undefined) {
      warn(header(role), 'not an authority URI, GNIS id or "local": left out', cell);
      return {};
    }
    return parsed;
  };
  /** A single-valued slot: a second, different value is kept as a note. */
  const single = (current: string | undefined, next: string, type: string) => {
    if (current === undefined || current === next) return next;
    draft.notes.push({ type, value: next });
    warn(header('value'), `a second ${type}: kept as a note`, next);
    return current;
  };
  switch (rule.target) {
    case 'skip':
      return;
    case 'title':
      if (value === undefined) break;
      draft.titles.push(
        draft.titles.some((t) => t.type === undefined)
          ? { type: 'alternative', title: value }
          : { title: value },
      );
      return;
    case 'alternativeTitle':
      if (value !== undefined) draft.titles.push({ type: 'alternative', title: value });
      return;
    case 'name': {
      const namePart = cells['namePart'];
      if (namePart === undefined) {
        warn(
          Object.values(headers).join(', '),
          'a name role or URI without a name: left out',
          Object.values(cells).join(' | '),
        );
        return;
      }
      const roles: string[] = [];
      for (const role of ['role', 'roleUri']) {
        const cell = cells[role];
        if (cell === undefined) continue;
        const code = toRelator(cell);
        if (code === undefined) warn(header(role), 'no MARC relator for this role: left out', cell);
        else roles.push(code);
      }
      const type = cells['type']?.toLowerCase();
      if (type !== undefined && !NAME_TYPES.has(type))
        warn(header('type'), 'not a MODS name type: left out', type);
      const uri = authority('uri');
      draft.names.push({
        ...(type !== undefined && NAME_TYPES.has(type)
          ? { type: type as Name['type'] & string }
          : {}),
        namePart,
        ...(roles.length > 0 ? { role: [...new Set(roles)] } : {}),
        ...uri,
      });
      return;
    }
    case 'typeOfResource': {
      const fromUri = cells['uri'] !== undefined ? toTypeOfResource(cells['uri']) : undefined;
      const fromLabel = value !== undefined ? toTypeOfResource(value) : undefined;
      const type = fromUri ?? fromLabel;
      if (type === undefined)
        warn(header('value'), 'not a MODS typeOfResource: left out', value ?? cells['uri'] ?? '');
      else draft.types.push(type);
      return;
    }
    case 'genre':
      if (value !== undefined) draft.genres.push(toTerm(value, authority('uri')));
      return;
    case 'form':
      if (value !== undefined) draft.forms.push(toTerm(value, authority('uri')));
      return;
    case 'subject': {
      if (value === undefined) break;
      const kind = rule.kind ?? 'topic';
      const uri = cells['uri'];
      if (uri !== undefined && toAuthority(uri) === undefined && !/^\S+:\/\//.test(uri)) {
        // A heading typed into the authority column: kept as a subject of its own.
        draft.subjects.push({ kind, value }, { kind, value: uri });
        warn(header('uri'), 'a heading in the authority column: kept as another subject', uri);
        return;
      }
      // Temporal subjects in US date form read better as ISO dates.
      const text = kind === 'temporal' ? (toEdtf(value) ?? value) : value;
      draft.subjects.push({ kind, value: text, ...authority('uri') });
      return;
    }
    case 'dateCreated': {
      if (value === undefined) break;
      const edtf = toEdtf(value);
      if (edtf === undefined) {
        draft.notes.push({ type: 'date', value });
        warn(header('value'), 'not a date EDTF can express: kept as a date note', value);
      } else draft.dateCreated = single(draft.dateCreated, edtf, 'date');
      return;
    }
    case 'place':
      if (value !== undefined) draft.places.push(value);
      return;
    case 'publisher':
      if (value !== undefined) draft.publishers.push(value);
      return;
    case 'extent':
      if (value !== undefined) draft.extents.push(value);
      return;
    case 'mediaType': {
      if (value === undefined) break;
      const type = toMediaType(value);
      if (type === undefined) warn(header('value'), 'not a media type: left out', value);
      else draft.mediaTypes.push(type);
      return;
    }
    case 'digitalOrigin': {
      if (value === undefined) break;
      const origin = DIGITAL_ORIGIN.find((o) => o === value.toLowerCase());
      if (origin === undefined) warn(header('value'), 'not a MODS digitalOrigin: left out', value);
      else draft.digitalOrigin = origin;
      return;
    }
    case 'physicalNote':
      if (value !== undefined) draft.physicalNotes.push(value);
      return;
    case 'technicalNote': {
      const labels = rule.labels ?? {};
      const parts = Object.entries(labels)
        .filter(([role]) => cells[role] !== undefined)
        .map(([role, label]) => `${label} ${cells[role] ?? ''}`.trim());
      if (parts.length > 0) draft.physicalNotes.push(`${parts.join('; ')}.`.replace(/\.\.$/, '.'));
      return;
    }
    case 'abstract':
      if (value !== undefined) draft.abstracts.push(value);
      return;
    case 'note': {
      if (value === undefined) break;
      const type = cells['type']?.toLowerCase() ?? rule.type;
      draft.notes.push({ ...(type !== undefined ? { type } : {}), value });
      return;
    }
    case 'description': {
      const type = cells['type'];
      if (value === undefined) {
        if (type !== undefined)
          warn(header('type'), 'a description type without a description: left out', type);
        return;
      }
      if (type === undefined || type.toLowerCase() === 'program') {
        draft.abstracts.push(value);
        return;
      }
      const noteType = DESCRIPTION_NOTE_TYPES[type.toLowerCase()];
      if (noteType !== undefined) {
        draft.notes.push({ type: noteType, value });
        return;
      }
      // The type cell holds text of its own (a misplaced description): keep both.
      draft.notes.push({ value }, { value: type });
      warn(header('type'), 'not a description type: kept as a note', type);
      return;
    }
    case 'relationNote': {
      const subject = cells['title'] ?? cells['identifier'];
      if (subject === undefined) break;
      const extra = [
        cells['title'] !== undefined ? cells['identifier'] : undefined,
        cells['url'],
      ].filter((part) => part !== undefined);
      const text = `${cells['type'] ?? 'related'}: ${subject}${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`;
      draft.notes.push({ type: 'related item', value: text });
      return;
    }
    case 'language': {
      const code = [cells['uri'], cells['code'], value]
        .filter((cell) => cell !== undefined)
        .map(toLanguage)
        .find((c) => c !== undefined);
      if (code === undefined) warn(header('value'), 'not a known language: left out', value ?? '');
      else draft.languages.push(code);
      return;
    }
    case 'identifier':
      if (value !== undefined) {
        draft.identifiers.push({
          ...(rule.type !== undefined ? { type: rule.type } : {}),
          value: rule.stem === true ? stem(value) : value,
        });
      }
      return;
    case 'ark':
      if (value === undefined) break;
      draft.identifiers.push({ type: 'ark', value });
      if (isHttpUri(value)) draft.urls.push({ value, access: 'object in context' });
      else warn(header('value'), 'the ARK is not a URL: kept as an identifier only', value);
      return;
    case 'physicalLocation':
      if (value !== undefined)
        draft.physicalLocation = single(draft.physicalLocation, value, 'physical location');
      return;
    case 'shelfLocator':
      if (value !== undefined)
        draft.shelfLocator = single(draft.shelfLocator, value, 'shelf locator');
      return;
    case 'rights': {
      const uri =
        cells['uri'] !== undefined
          ? normalizeRightsUri(cells['uri'])
          : value !== undefined
            ? rightsUriOf(value)
            : undefined;
      if (uri !== undefined && !isRightsUri(uri)) {
        warn(header('uri'), 'not a rightsstatements.org or Creative Commons URI: left out', uri);
      }
      const statement = {
        type: 'use and reproduction' as const,
        ...(value !== undefined ? { value } : {}),
        ...(uri !== undefined && isRightsUri(uri) ? { uri } : {}),
      };
      if (statement.value !== undefined || 'uri' in statement) draft.rights.push(statement);
      return;
    }
    case 'host':
      if (value !== undefined) draft.hosts.push(value);
      return;
    case 'inscription': {
      if (value === undefined) break;
      const old = OLD_FILE_NAME.exec(value);
      if (old?.[1] !== undefined) draft.identifiers.push({ type: 'local', value: old[1] });
      else if (value.startsWith("[Cataloger's note")) draft.notes.push({ value });
      else draft.notes.push({ type: 'inscription', value });
      return;
    }
    case 'annotation':
      if (value === undefined) break;
      if (INITIALS.test(value)) warn(header('value'), "cataloger's initials: left out", value);
      else draft.notes.push({ value });
      return;
    case 'media':
      // LUNA exports a book's thumbnail URL as its media file name: a later media column
      // (the VRA File Name) names its file instead.
      if (value === undefined || draft.media !== undefined) return;
      if (/^https?:\/\//.test(value)) {
        warn(header('value'), 'a URL, not a file name: another column names the file', value);
      } else draft.media = value;
      return;
    case 'label':
      if (value !== undefined) draft.label = value.replace(/\s+/g, ' ');
      return;
    case 'recordId':
      if (value !== undefined) {
        draft.recordId = value;
        draft.identifiers.push({ type: 'luna', value });
      }
      return;
  }
  // A group with values only in its secondary columns (a URI without its term, ...).
  warn(
    Object.values(headers).join(', '),
    'values without the field they qualify: left out',
    Object.values(cells).join(' | '),
  );
}

/** Converts a LUNA export of `schema` to MODS profile records, with a report of every column. */
export function convertLunaExport(data: LunaExport, schema: LunaSchema): Conversion {
  const { occurrences, claimedBy } = occurrencesOf(schema, data.headers);
  const warnings = new Map<
    string,
    { count: number; examples: { row: number; header: string; value: string }[] }
  >();
  const records: ConvertedRecord[] = [];
  const failed: FailedRecord[] = [];

  for (const row of data.rows) {
    const draft = new Draft();
    const warn: Warn = (header, message, value) => {
      const entry = warnings.get(message) ?? { count: 0, examples: [] };
      entry.count += 1;
      if (entry.examples.length < 5) entry.examples.push({ row: row.row, header, value });
      warnings.set(message, entry);
    };
    for (const occurrence of occurrences) {
      const cells = cellsOf(row, occurrence, warn);
      if (Object.keys(cells).length > 0) apply(draft, occurrence, cells, warn);
    }
    const media = draft.media ?? '';
    const candidate = draft.record();
    const result = validateRecord(candidate);
    if (!result.ok) {
      failed.push({
        row: row.row,
        media,
        issues: result.issues.map(
          (issue) => `${formatPath(issue.path) || '(record)'}: ${issue.message}`,
        ),
      });
      continue;
    }
    if (media === '') {
      failed.push({ row: row.row, media, issues: ['no media file name (lnexp_MEDIAFILENAME)'] });
      continue;
    }
    records.push({
      row: row.row,
      media,
      recordId: draft.recordId,
      label: draft.label,
      record: result.record,
    });
  }

  const use = (header: string): ColumnUse => {
    const values = data.rows.map((row) => clean(row.cells[header] ?? '')).filter((v) => v !== '');
    return {
      header,
      filled: values.length,
      examples: [...new Set(values)]
        .slice(0, 3)
        .map((v) => (v.length > 120 ? `${v.slice(0, 117)}...` : v)),
    };
  };
  const mapped: MappedColumn[] = [];
  const skipped: SkippedColumn[] = [];
  const unmapped: ColumnUse[] = [];
  for (const header of data.headers) {
    const rule = claimedBy.get(header);
    if (rule === undefined) unmapped.push(use(header));
    else if (rule.target === 'skip') skipped.push({ ...use(header), reason: rule.reason ?? '' });
    else mapped.push({ ...use(header), target: rule.target });
  }
  return {
    records,
    report: {
      schema: schema.id,
      rows: data.rows.length,
      converted: records.length,
      failed,
      mapped,
      skipped,
      unmapped: unmapped
        .filter((column) => column.filled > 0)
        .concat(unmapped.filter((column) => column.filled === 0)),
      warnings: [...warnings.entries()]
        .map(([message, entry]) => ({ message, ...entry }))
        .sort((a, b) => b.count - a.count),
    },
  };
}

function cellsOf(row: LunaRow, occurrence: Occurrence, warn: Warn): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const [role, header] of Object.entries(occurrence.headers)) {
    const typed = clean(row.cells[header] ?? '');
    const value = repairMojibake(typed);
    if (value !== typed) warn(header, 'UTF-8 text once read as Windows-1252: repaired', typed);
    if (value !== '') cells[role] = value;
  }
  return cells;
}
