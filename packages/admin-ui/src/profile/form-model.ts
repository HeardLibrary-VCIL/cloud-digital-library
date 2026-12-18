import '../zod-config.js';
import { validateRecord } from '@cdl/domain/profile';
import type { CodedTermScheme } from '../api/client.js';
import type { JsonSchema } from '../api/queries.js';

/**
 * The model behind the profile-driven About form (ADR 0024). The form is rendered from the
 * profile's JSON Schema (`GET /profile`), the subset of JSON Schema the MODS profile uses:
 * objects, arrays, strings with `enum`, `maxLength` and `pattern`. Values are edited as plain
 * JSON; `prune` removes what the profile treats as absent (empty strings, empty arrays and
 * objects) before validation and saving, and `validateRecord` is the API's own validator from
 * `@cdl/domain`, so the form reports exactly the errors the API would.
 */

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Path = readonly (string | number)[];

/** JSON Pointer of a path, as the API reports errors (`/titleInfo/0/title`). */
export function pointerOf(path: Path): string {
  return path.map((key) => `/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** Schema path without indices, the key of `FIELD_HINTS`: `name[].role[]`. */
export function shapeOf(path: Path): string {
  return path
    .map((key, index) => (typeof key === 'number' ? '[]' : index === 0 ? key : `.${key}`))
    .join('');
}

export function getAt(value: Json | undefined, path: Path): Json | undefined {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = Array.isArray(current)
      ? current[key as number]
      : (current as Record<string, Json>)[key as string];
  }
  return current;
}

/** A copy of `value` with `next` at `path` (`undefined` removes the key or array element). */
export function setAt(value: Json | undefined, path: Path, next: Json | undefined): Json {
  const [key, ...rest] = path;
  if (key === undefined) return next ?? null;
  if (typeof key === 'number') {
    const array = Array.isArray(value) ? [...value] : [];
    const child = rest.length === 0 ? next : setAt(array[key], rest, next);
    if (child === undefined) array.splice(key, 1);
    else array[key] = child;
    return array;
  }
  const record: Record<string, Json> =
    value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  const child = rest.length === 0 ? next : setAt(record[key], rest, next);
  if (child === undefined) {
    return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
  }
  return { ...record, [key]: child };
}

/** Moves an array element at `path` by `delta` places. */
export function moveAt(value: Json, path: Path, index: number, delta: -1 | 1): Json {
  const array = getAt(value, path);
  if (!Array.isArray(array)) return value;
  const target = index + delta;
  if (target < 0 || target >= array.length) return value;
  const next = [...array];
  const [item] = next.splice(index, 1);
  if (item !== undefined) next.splice(target, 0, item);
  return setAt(value, path, next);
}

/** Drops empty strings, arrays and objects, which the profile treats as absent. */
export function prune(value: Json | undefined): Json | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (Array.isArray(value)) {
    const items = value.map(prune).filter((item) => item !== undefined);
    return items.length === 0 ? undefined : items;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .map(([key, child]) => [key, prune(child)] as const)
      .filter(([, child]) => child !== undefined);
    return entries.length === 0 ? undefined : (Object.fromEntries(entries) as Json);
  }
  return value;
}

/** Errors of the record keyed by JSON pointer; empty when the record is valid. */
export function validate(record: Json | undefined): Map<string, string> {
  const result = validateRecord(prune(record) ?? {});
  const errors = new Map<string, string>();
  if (!result.ok) {
    for (const issue of result.issues) {
      const pointer = pointerOf(issue.path);
      if (!errors.has(pointer)) errors.set(pointer, issue.message);
    }
  }
  return errors;
}

/** An empty value of the schema's type, for "Add" buttons. */
export function emptyOf(schema: JsonSchema): Json {
  switch (schema.type) {
    case 'object':
      return {};
    case 'array':
      return [];
    default:
      return '';
  }
}

/** How a field is edited beyond what its schema says. */
export type FieldHint =
  | { readonly kind: 'textarea' }
  | { readonly kind: 'coded-term'; readonly schemes: readonly CodedTermScheme[] };

/**
 * Profile fields with a better widget than a text input. Keys are `shapeOf` paths. Coded-term
 * fields pick from the API's vocabularies: relator codes for name roles, rights statements and
 * Creative Commons licenses for access-condition URIs.
 */
export const FIELD_HINTS: Readonly<Record<string, FieldHint>> = {
  'abstract[]': { kind: 'textarea' },
  'note[].value': { kind: 'textarea' },
  'physicalDescription.note[]': { kind: 'textarea' },
  'accessCondition[].value': { kind: 'textarea' },
  'name[].role[]': { kind: 'coded-term', schemes: ['marc_relator'] },
  'accessCondition[].uri': { kind: 'coded-term', schemes: ['rights_statement', 'license'] },
};

/** The display label of a field: its schema title, or the property name. */
export function labelOf(schema: JsonSchema, key: string | number): string {
  return schema.title ?? (typeof key === 'number' ? `Item ${String(key + 1)}` : key);
}

/** One line describing an array item, for collapsed item headers. */
export function summaryOf(value: Json | undefined): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['title', 'namePart', 'value', 'kind', 'type']) {
      const field = value[key];
      if (typeof field === 'string' && field !== '') return field;
    }
  }
  return '';
}
