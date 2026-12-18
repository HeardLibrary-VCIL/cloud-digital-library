/**
 * Field-level differences between two saved versions of a work, computed in the browser from
 * the revision snapshots (each is the whole work as the API showed it after that write).
 *
 * A snapshot flattens to one entry per leaf value, keyed by a path such as `published`,
 * `titleInfo[1].title` or `subject[2].value`: MODS fields lose their `mods.` prefix and list
 * positions count from 1, the way catalogers number repeated elements. Bookkeeping that every
 * write changes (version, timestamps, who) and values derived from MODS (year range) are left out.
 */

export type ChangeKind = 'added' | 'removed' | 'changed' | 'unchanged';

export interface FieldChange {
  readonly path: string;
  readonly kind: ChangeKind;
  /** The value before this version (absent when added). */
  readonly before?: string;
  /** The value in this version (absent when removed). */
  readonly after?: string;
}

const IGNORED = new Set([
  'id',
  'version',
  'createdAt',
  'createdBy',
  'updatedAt',
  'updatedBy',
  'yearStart',
  'yearEnd',
]);

function show(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function walk(value: unknown, path: string, into: Map<string, string>) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walk(item, `${path}[${String(index + 1)}]`, into);
    });
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      walk(item, path === '' ? key : `${path}.${key}`, into);
    }
    return;
  }
  if (value !== undefined) into.set(path, show(value));
}

/** A snapshot as `path → value`, in the record's own order (work fields, then MODS). */
export function flattenSnapshot(snapshot: Record<string, unknown>): Map<string, string> {
  const fields = new Map<string, string>();
  for (const [key, value] of Object.entries(snapshot)) {
    if (IGNORED.has(key)) continue;
    if (key === 'mods') walk(value, '', fields);
    else walk(value, key, fields);
  }
  return fields;
}

/**
 * Every field of `after` compared with `before` (`undefined`: the first version, so all its
 * fields are added). Fields keep `after`'s order; removed ones follow where they were.
 */
export function diffSnapshots(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): FieldChange[] {
  const old = before === undefined ? new Map<string, string>() : flattenSnapshot(before);
  const now = flattenSnapshot(after);
  const changes: FieldChange[] = [];
  for (const [path, value] of now) {
    const was = old.get(path);
    if (was === undefined) changes.push({ path, kind: 'added', after: value });
    else if (was === value) changes.push({ path, kind: 'unchanged', before: was, after: value });
    else changes.push({ path, kind: 'changed', before: was, after: value });
  }
  for (const [path, value] of old) {
    if (!now.has(path)) changes.push({ path, kind: 'removed', before: value });
  }
  return changes;
}

const FIELD_NAMES: Record<string, string> = {
  accessionNumber: 'accession number',
  workType: 'work type',
  behavior: 'viewing behavior',
  visibility: 'visibility',
  profileVersion: 'profile version',
  representativeFileSetId: 'representative image',
  titleInfo: 'title',
  name: 'names',
  typeOfResource: 'type of resource',
  genre: 'genre',
  originInfo: 'origin',
  language: 'language',
  physicalDescription: 'physical description',
  abstract: 'abstract',
  tableOfContents: 'table of contents',
  note: 'notes',
  subject: 'subjects',
  classification: 'classification',
  relatedItem: 'related items',
  identifier: 'identifiers',
  location: 'location',
  accessCondition: 'access conditions',
  recordInfo: 'record info',
};

/** The top-level field of a path, as words: `titleInfo[1].title` → "title". */
export function fieldName(path: string): string {
  const key = /^[^.[]+/.exec(path)?.[0] ?? path;
  return FIELD_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

function list(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  if (words.length === 2) return `${words[0] ?? ''} and ${words[1] ?? ''}`;
  if (words.length === 3) return `${words[0] ?? ''}, ${words[1] ?? ''} and ${words[2] ?? ''}`;
  return `${words.slice(0, 2).join(', ')} and ${String(words.length - 2)} more fields`;
}

/**
 * One line on what a version did, from its changes: "Added abstract", "Published",
 * "Changed title and subjects". `first` is version 1 (the record was created).
 */
export function summarize(changes: readonly FieldChange[], first: boolean): string {
  if (first) return 'Created';
  const changed = changes.filter((c) => c.kind !== 'unchanged');
  if (changed.length === 0) return 'Saved without field changes';
  const published = changed.find((c) => c.path === 'published');
  const byField = new Map<string, Set<ChangeKind>>();
  for (const change of changed) {
    if (change.path === 'published') continue;
    const name = fieldName(change.path);
    byField.set(name, (byField.get(name) ?? new Set()).add(change.kind));
  }
  const groups: Record<'Added' | 'Removed' | 'Changed', string[]> = {
    Added: [],
    Removed: [],
    Changed: [],
  };
  for (const [name, kinds] of byField) {
    const only = kinds.size === 1 ? [...kinds][0] : undefined;
    groups[only === 'added' ? 'Added' : only === 'removed' ? 'Removed' : 'Changed'].push(name);
  }
  const parts = [
    ...(published !== undefined ? [published.after === 'true' ? 'Published' : 'Unpublished'] : []),
    ...(['Added', 'Changed', 'Removed'] as const)
      .filter((verb) => groups[verb].length > 0)
      .map((verb) => `${verb} ${list(groups[verb])}`),
  ];
  const text = parts.map((part, index) => (index === 0 ? part : part.toLowerCase())).join('; ');
  return text;
}
