import type { Element } from '@xmldom/xmldom';
import { isEdtf } from './edtf.js';
import {
  formatPath,
  validateRecord,
  type AccessCondition,
  type ModsRecord,
  type Name,
  type RelatedItem,
  type Subject,
  type Term,
  type TitleInfo,
  type Url,
} from './profile.js';
import { MODS_NAMESPACE, RELATOR_AUTHORITY_URI, XLINK_NAMESPACE } from './vocab.js';
import {
  childElements,
  readXml,
  XmlSecurityError,
  XmlSyntaxError,
  type ReadXmlOptions,
} from './xml.js';

/**
 * Reads MODS XML into the CU profile. Anything outside the profile is dropped with a warning
 * (so imports from LUNA or elsewhere report exactly what they lose); the result is then
 * validated, so a successful parse is always a valid record.
 */

/** A location in the source document (`/mods/name[2]/role[1]`) and what happened there. */
export interface ModsWarning {
  readonly path: string;
  readonly message: string;
}

/** A reason the document or record was rejected; `path` is a record path or a document path. */
export interface ModsError {
  readonly path: string;
  readonly message: string;
}

export type ModsParseResult =
  | { readonly ok: true; readonly record: ModsRecord; readonly warnings: readonly ModsWarning[] }
  | {
      readonly ok: false;
      readonly errors: readonly ModsError[];
      readonly warnings: readonly ModsWarning[];
    };

export type ModsCollectionParseResult =
  | { readonly ok: true; readonly records: readonly ModsParseResult[] }
  | { readonly ok: false; readonly errors: readonly ModsError[] };

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Draft = { -readonly [K in keyof ModsRecord]?: unknown };

/** Attributes that carry no profile data and are dropped silently. */
const SILENT_ATTRS = new Set(['version', 'xsi:schemaLocation', 'ID']);

class Reader {
  readonly warnings: ModsWarning[] = [];

  warn(path: string, message: string): void {
    this.warnings.push({ path, message });
  }

  /** Reads the given attributes; warns about any other attribute on the element. */
  attrs<K extends string>(
    element: Element,
    path: string,
    names: readonly K[],
  ): Partial<Record<K, string>> {
    const result: Partial<Record<K, string>> = {};
    for (let i = 0; i < element.attributes.length; i++) {
      const attr = element.attributes.item(i);
      if (attr === null) continue;
      const name =
        attr.namespaceURI === XLINK_NAMESPACE ? `xlink:${attr.localName ?? ''}` : attr.name;
      if (name === 'xmlns' || name.startsWith('xmlns:') || SILENT_ATTRS.has(name)) continue;
      if ((names as readonly string[]).includes(name)) {
        const value = attr.value.trim();
        if (value !== '') result[name as K] = value;
      } else {
        this.warn(`${path}/@${name}`, 'attribute is not in the CU profile; dropped');
      }
    }
    return result;
  }

  /** Own text (child elements are dropped with a warning), trimmed; undefined when empty. */
  text(element: Element, path: string): string | undefined {
    let raw = '';
    for (let node = element.firstChild; node !== null; node = node.nextSibling) {
      if (node.nodeType === node.TEXT_NODE || node.nodeType === node.CDATA_SECTION_NODE) {
        raw += node.nodeValue ?? '';
      } else if (node.nodeType === node.ELEMENT_NODE) {
        const child = node as Element;
        this.warn(
          `${path}/${child.localName ?? child.tagName}`,
          'unexpected element inside a text value; dropped',
        );
      }
    }
    const value = raw.trim();
    if (value === '') {
      this.warn(path, 'empty element; dropped');
      return undefined;
    }
    return value;
  }

  /** MODS children grouped by local name, with 1-based positions for paths. */
  children(element: Element, path: string): { name: string; element: Element; path: string }[] {
    const counts = new Map<string, number>();
    const result: { name: string; element: Element; path: string }[] = [];
    for (const child of childElements(element)) {
      const name = child.localName ?? child.tagName;
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      const childPath = `${path}/${name}[${n}]`;
      if (child.namespaceURI !== MODS_NAMESPACE) {
        this.warn(childPath, 'element is not in the MODS namespace; dropped');
        continue;
      }
      result.push({ name, element: child, path: childPath });
    }
    return result;
  }

  unsupported(path: string): void {
    this.warn(path, 'element is not in the CU profile; dropped');
  }
}

function push(draft: Draft, key: keyof ModsRecord, value: unknown): void {
  const list = (draft[key] as unknown[] | undefined) ?? [];
  list.push(value);
  draft[key] = list;
}

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

type AuthorityAttrs = Partial<Record<'authority' | 'authorityURI' | 'valueURI', string>>;

function authority(reader: Reader, element: Element, path: string): AuthorityAttrs;
function authority<K extends string>(
  reader: Reader,
  element: Element,
  path: string,
  extra: readonly K[],
): AuthorityAttrs & Partial<Record<K, string>>;
function authority(reader: Reader, element: Element, path: string, extra: readonly string[] = []) {
  return reader.attrs(element, path, ['authority', 'authorityURI', 'valueURI', ...extra]);
}

function readTitleInfo(reader: Reader, element: Element, path: string): TitleInfo | undefined {
  const { type } = reader.attrs(element, path, ['type']);
  const parts: Partial<
    Record<'nonSort' | 'title' | 'subTitle' | 'partNumber' | 'partName', string>
  > = {};
  for (const child of reader.children(element, path)) {
    if (
      child.name === 'nonSort' ||
      child.name === 'title' ||
      child.name === 'subTitle' ||
      child.name === 'partNumber' ||
      child.name === 'partName'
    ) {
      reader.attrs(child.element, child.path, []);
      const value = reader.text(child.element, child.path);
      if (value === undefined) continue;
      if (parts[child.name] !== undefined) {
        reader.warn(child.path, `repeated ${child.name}; only the first is kept`);
        continue;
      }
      parts[child.name] = value;
    } else {
      reader.unsupported(child.path);
    }
  }
  if (parts.title === undefined) {
    reader.warn(path, 'titleInfo without a title; dropped');
    return undefined;
  }
  return defined({ type, ...parts, title: parts.title }) as TitleInfo;
}

function relatorCode(reader: Reader, role: Element, path: string): string | undefined {
  let code: string | undefined;
  for (const term of reader.children(role, path)) {
    if (term.name !== 'roleTerm') {
      reader.unsupported(term.path);
      continue;
    }
    const attrs = reader.attrs(term.element, term.path, [
      'type',
      'authority',
      'authorityURI',
      'valueURI',
    ]);
    const value = (term.element.textContent ?? '').trim();
    const fromUri = attrs.valueURI?.startsWith(`${RELATOR_AUTHORITY_URI}/`)
      ? attrs.valueURI.slice(RELATOR_AUTHORITY_URI.length + 1)
      : undefined;
    if (
      attrs.type === 'code' &&
      (attrs.authority === undefined || attrs.authority === 'marcrelator')
    ) {
      code ??= value;
    } else if (fromUri !== undefined) {
      code ??= fromUri;
    }
  }
  if (code === undefined) {
    reader.warn(path, 'role without a MARC relator code or relator URI; dropped');
  }
  return code;
}

function readName(reader: Reader, element: Element, path: string): Name | undefined {
  const attrs = authority(reader, element, path, ['type']);
  const parts: string[] = [];
  const roles: string[] = [];
  for (const child of reader.children(element, path)) {
    if (child.name === 'namePart') {
      reader.attrs(child.element, child.path, []);
      const value = reader.text(child.element, child.path);
      if (value !== undefined) parts.push(value);
    } else if (child.name === 'role') {
      const code = relatorCode(reader, child.element, child.path);
      if (code !== undefined && !roles.includes(code)) roles.push(code);
    } else {
      reader.unsupported(child.path);
    }
  }
  if (parts.length === 0) {
    reader.warn(path, 'name without a namePart; dropped');
    return undefined;
  }
  if (parts.length > 1) reader.warn(path, 'several nameParts joined with ", "');
  return defined({
    type: attrs.type,
    namePart: parts.join(', '),
    role: roles.length > 0 ? roles : undefined,
    authority: attrs.authority,
    authorityURI: attrs.authorityURI,
    valueURI: attrs.valueURI,
  }) as Name;
}

function readTerm(reader: Reader, element: Element, path: string): Term | undefined {
  const attrs = authority(reader, element, path);
  const value = reader.text(element, path);
  return value === undefined ? undefined : defined<Term>({ value, ...attrs });
}

const DATE_QUALIFIERS: Readonly<Record<string, string>> = { approximate: '~', questionable: '?' };

/** Collapses MODS date elements (possibly `point="start"`/`"end"`) into one EDTF string. */
function readDate(
  reader: Reader,
  elements: readonly { element: Element; path: string }[],
): string | undefined {
  let single: { value: string; edtf: boolean } | undefined;
  let start: string | undefined;
  let end: string | undefined;
  for (const { element, path } of elements) {
    const attrs = reader.attrs(element, path, ['encoding', 'point', 'qualifier', 'keyDate']);
    let value = reader.text(element, path);
    if (value === undefined) continue;
    if (attrs.qualifier !== undefined) {
      const mark = DATE_QUALIFIERS[attrs.qualifier];
      if (mark !== undefined && isEdtf(value) && !value.includes('/') && !/[?~%]$/.test(value)) {
        value += mark;
      } else {
        reader.warn(
          `${path}/@qualifier`,
          `qualifier "${attrs.qualifier}" has no EDTF form here; dropped`,
        );
      }
    }
    if (attrs.point === 'start') {
      start ??= value;
    } else if (attrs.point === 'end') {
      end ??= value;
    } else {
      const edtf = attrs.encoding === 'edtf' || isEdtf(value);
      if (single === undefined || (edtf && !single.edtf)) {
        if (single !== undefined) reader.warn(path, `replaces non-EDTF date "${single.value}"`);
        single = { value, edtf };
      } else {
        reader.warn(path, 'another date of the same kind; dropped');
      }
    }
  }
  if (start !== undefined || end !== undefined) {
    if (single !== undefined)
      reader.warn(
        elements[0]?.path ?? '',
        `date "${single.value}" replaced by the start/end range`,
      );
    return `${start ?? ''}/${end ?? ''}`;
  }
  return single?.value;
}

function readOriginInfo(
  reader: Reader,
  elements: readonly { element: Element; path: string }[],
  draft: Draft,
): void {
  const created: { element: Element; path: string }[] = [];
  const issued: { element: Element; path: string }[] = [];
  const place: string[] = [];
  const publisher: string[] = [];
  let edition: string | undefined;
  for (const { element, path } of elements) {
    reader.attrs(element, path, []);
    for (const child of reader.children(element, path)) {
      switch (child.name) {
        case 'dateCreated':
          created.push(child);
          break;
        case 'dateIssued':
          issued.push(child);
          break;
        case 'place':
          for (const term of reader.children(child.element, child.path)) {
            const { type } = reader.attrs(term.element, term.path, [
              'type',
              'authority',
              'authorityURI',
              'valueURI',
            ]);
            if (term.name !== 'placeTerm' || type === 'code') {
              reader.unsupported(term.path);
              continue;
            }
            const value = reader.text(term.element, term.path);
            if (value !== undefined) place.push(value);
          }
          break;
        case 'publisher': {
          reader.attrs(child.element, child.path, []);
          const value = reader.text(child.element, child.path);
          if (value !== undefined) publisher.push(value);
          break;
        }
        case 'edition': {
          reader.attrs(child.element, child.path, []);
          const value = reader.text(child.element, child.path);
          if (value !== undefined && edition !== undefined)
            reader.warn(child.path, 'repeated edition; dropped');
          else edition = value;
          break;
        }
        default:
          reader.unsupported(child.path);
      }
    }
  }
  const origin = defined({
    dateCreated: readDate(reader, created),
    dateIssued: readDate(reader, issued),
    place: place.length > 0 ? place : undefined,
    publisher: publisher.length > 0 ? publisher : undefined,
    edition,
  });
  if (Object.keys(origin).length > 0) draft.originInfo = origin;
}

function readLanguage(reader: Reader, element: Element, path: string): string | undefined {
  reader.attrs(element, path, []);
  let code: string | undefined;
  for (const term of reader.children(element, path)) {
    if (term.name !== 'languageTerm') {
      reader.unsupported(term.path);
      continue;
    }
    const attrs = reader.attrs(term.element, term.path, [
      'type',
      'authority',
      'authorityURI',
      'valueURI',
    ]);
    const value = (term.element.textContent ?? '').trim();
    if (
      attrs.type === 'code' &&
      (attrs.authority === undefined || attrs.authority === 'iso639-2b')
    ) {
      code ??= value;
    }
  }
  if (code === undefined) reader.warn(path, 'language without an ISO 639-2/B code; dropped');
  return code;
}

function readPhysicalDescription(
  reader: Reader,
  elements: readonly { element: Element; path: string }[],
  draft: Draft,
): void {
  const form: Term[] = [];
  const extent: string[] = [];
  const mediaTypes: string[] = [];
  const notes: string[] = [];
  let digitalOrigin: string | undefined;
  for (const { element, path } of elements) {
    reader.attrs(element, path, []);
    for (const child of reader.children(element, path)) {
      if (child.name === 'form') {
        const term = readTerm(reader, child.element, child.path);
        if (term !== undefined) form.push(term);
        continue;
      }
      if (!['extent', 'internetMediaType', 'digitalOrigin', 'note'].includes(child.name)) {
        reader.unsupported(child.path);
        continue;
      }
      reader.attrs(child.element, child.path, []);
      const value = reader.text(child.element, child.path);
      if (value === undefined) continue;
      if (child.name === 'extent') extent.push(value);
      else if (child.name === 'internetMediaType') mediaTypes.push(value);
      else if (child.name === 'note') notes.push(value);
      else if (digitalOrigin === undefined) digitalOrigin = value;
      else reader.warn(child.path, 'repeated digitalOrigin; dropped');
    }
  }
  const physical = defined({
    extent: extent.length > 0 ? extent : undefined,
    form: form.length > 0 ? form : undefined,
    internetMediaType: mediaTypes.length > 0 ? mediaTypes : undefined,
    digitalOrigin,
    note: notes.length > 0 ? notes : undefined,
  });
  if (Object.keys(physical).length > 0) draft.physicalDescription = physical;
}

const SUBJECT_COMPONENTS = new Set(['topic', 'geographic', 'temporal', 'name']);

function readSubject(reader: Reader, element: Element, path: string): Subject[] {
  const outer = authority(reader, element, path);
  const subjects: Subject[] = [];
  for (const child of reader.children(element, path)) {
    if (!SUBJECT_COMPONENTS.has(child.name)) {
      reader.unsupported(child.path);
      continue;
    }
    const inner =
      child.name === 'name'
        ? authority(reader, child.element, child.path, ['type'])
        : authority(
            reader,
            child.element,
            child.path,
            child.name === 'temporal' ? ['encoding'] : [],
          );
    let value: string | undefined;
    if (child.name === 'name') {
      const parts: string[] = [];
      for (const part of reader.children(child.element, child.path)) {
        if (part.name !== 'namePart') {
          reader.unsupported(part.path);
          continue;
        }
        reader.attrs(part.element, part.path, []);
        const text = reader.text(part.element, part.path);
        if (text !== undefined) parts.push(text);
      }
      if (parts.length > 1) reader.warn(child.path, 'several nameParts joined with ", "');
      value = parts.length > 0 ? parts.join(', ') : undefined;
      if (value === undefined) reader.warn(child.path, 'name without a namePart; dropped');
    } else {
      value = reader.text(child.element, child.path);
    }
    if (value === undefined) continue;
    const own =
      inner.authority !== undefined ||
      inner.authorityURI !== undefined ||
      inner.valueURI !== undefined;
    const source = own ? inner : outer;
    subjects.push(
      defined({
        kind: child.name as Subject['kind'],
        value,
        nameType: child.name === 'name' ? (inner as { type?: string }).type : undefined,
        authority: source.authority,
        authorityURI: source.authorityURI,
        valueURI: source.valueURI,
      }) as Subject,
    );
  }
  if (subjects.length > 1) {
    reader.warn(
      path,
      `subject with ${subjects.length} components split into ${subjects.length} subjects`,
    );
  }
  return subjects;
}

function readRelatedItem(reader: Reader, element: Element, path: string): RelatedItem | undefined {
  const { type } = reader.attrs(element, path, ['type']);
  if (type !== 'host') {
    reader.warn(path, `relatedItem type "${type ?? ''}" is not in the CU profile; dropped`);
    return undefined;
  }
  let title: string | undefined;
  let identifier: string | undefined;
  let url: string | undefined;
  for (const child of reader.children(element, path)) {
    if (child.name === 'titleInfo') {
      const info = readTitleInfo(reader, child.element, child.path);
      if (info !== undefined && title === undefined) title = info.title;
      else if (info !== undefined) reader.warn(child.path, 'repeated titleInfo; dropped');
    } else if (child.name === 'identifier' && identifier === undefined) {
      reader.attrs(child.element, child.path, []);
      identifier = reader.text(child.element, child.path);
    } else if (child.name === 'location' && url === undefined) {
      for (const part of reader.children(child.element, child.path)) {
        if (part.name === 'url' && url === undefined) {
          reader.attrs(part.element, part.path, []);
          url = reader.text(part.element, part.path);
        } else {
          reader.unsupported(part.path);
        }
      }
    } else {
      reader.unsupported(child.path);
    }
  }
  if (title === undefined) {
    reader.warn(path, 'relatedItem without a title; dropped');
    return undefined;
  }
  return defined({ type, title, identifier, url }) as RelatedItem;
}

function readLocation(
  reader: Reader,
  elements: readonly { element: Element; path: string }[],
  draft: Draft,
): void {
  const location: Partial<Mutable<{ physicalLocation: string; shelfLocator: string; url: Url[] }>> =
    {};
  const urls: Url[] = [];
  for (const { element, path } of elements) {
    reader.attrs(element, path, []);
    for (const child of reader.children(element, path)) {
      if (child.name === 'url') {
        const attrs = reader.attrs(child.element, child.path, ['usage', 'access', 'note']);
        const value = reader.text(child.element, child.path);
        if (value === undefined) continue;
        const usage = attrs.usage === 'primary display' ? 'primary' : attrs.usage;
        urls.push(defined({ value, usage, access: attrs.access, note: attrs.note }) as Url);
      } else if (child.name === 'physicalLocation' || child.name === 'shelfLocator') {
        reader.attrs(child.element, child.path, []);
        const value = reader.text(child.element, child.path);
        if (value === undefined) continue;
        if (location[child.name] === undefined) location[child.name] = value;
        else reader.warn(child.path, `repeated ${child.name}; dropped`);
      } else {
        reader.unsupported(child.path);
      }
    }
  }
  if (urls.length > 0) location.url = urls;
  if (Object.keys(location).length > 0) draft.location = location;
}

const ACCESS_TYPES: Readonly<Record<string, string>> = {
  useAndReproduction: 'use and reproduction',
  restrictionOnAccess: 'restriction on access',
};

function readAccessCondition(
  reader: Reader,
  element: Element,
  path: string,
): AccessCondition | undefined {
  const attrs = reader.attrs(element, path, ['type', 'xlink:href']);
  const value = (element.textContent ?? '').trim();
  for (const child of childElements(element)) {
    reader.warn(
      `${path}/${child.localName ?? child.tagName}`,
      'structured access conditions are not in the CU profile; dropped',
    );
  }
  if (value === '' && attrs['xlink:href'] === undefined) {
    reader.warn(path, 'empty accessCondition; dropped');
    return undefined;
  }
  const type = attrs.type === undefined ? undefined : (ACCESS_TYPES[attrs.type] ?? attrs.type);
  return defined({
    type,
    value: value === '' || childElements(element).length > 0 ? undefined : value,
    uri: attrs['xlink:href'],
  }) as AccessCondition;
}

function readMods(reader: Reader, mods: Element, path: string): Draft {
  reader.attrs(mods, path, []);
  const draft: Draft = {};
  const grouped = new Map<string, { element: Element; path: string }[]>();
  for (const child of reader.children(mods, path)) {
    const list = grouped.get(child.name) ?? [];
    list.push(child);
    grouped.set(child.name, list);
  }

  for (const [name, children] of grouped) {
    switch (name) {
      case 'originInfo':
        readOriginInfo(reader, children, draft);
        continue;
      case 'physicalDescription':
        readPhysicalDescription(reader, children, draft);
        continue;
      case 'location':
        readLocation(reader, children, draft);
        continue;
    }
    for (const { element, path: childPath } of children) {
      switch (name) {
        case 'titleInfo': {
          const value = readTitleInfo(reader, element, childPath);
          if (value !== undefined) push(draft, 'titleInfo', value);
          break;
        }
        case 'name': {
          const value = readName(reader, element, childPath);
          if (value !== undefined) push(draft, 'name', value);
          break;
        }
        case 'typeOfResource': {
          reader.attrs(element, childPath, []);
          const value = reader.text(element, childPath);
          if (value !== undefined) push(draft, 'typeOfResource', value);
          break;
        }
        case 'genre': {
          const value = readTerm(reader, element, childPath);
          if (value !== undefined) push(draft, 'genre', value);
          break;
        }
        case 'language': {
          const value = readLanguage(reader, element, childPath);
          if (value !== undefined) push(draft, 'language', value);
          break;
        }
        case 'abstract': {
          reader.attrs(element, childPath, []);
          const value = reader.text(element, childPath);
          if (value !== undefined) push(draft, 'abstract', value);
          break;
        }
        case 'note': {
          const { type } = reader.attrs(element, childPath, ['type']);
          const value = reader.text(element, childPath);
          if (value !== undefined) push(draft, 'note', defined({ type, value }));
          break;
        }
        case 'subject':
          for (const subject of readSubject(reader, element, childPath))
            push(draft, 'subject', subject);
          break;
        case 'relatedItem': {
          const value = readRelatedItem(reader, element, childPath);
          if (value !== undefined) push(draft, 'relatedItem', value);
          break;
        }
        case 'identifier': {
          const { type, invalid } = reader.attrs(element, childPath, ['type', 'invalid']);
          const value = reader.text(element, childPath);
          if (invalid === 'yes') reader.warn(childPath, 'invalid identifier; dropped');
          else if (value !== undefined) push(draft, 'identifier', defined({ type, value }));
          break;
        }
        case 'accessCondition': {
          const value = readAccessCondition(reader, element, childPath);
          if (value !== undefined) push(draft, 'accessCondition', value);
          break;
        }
        default:
          reader.unsupported(childPath);
      }
    }
  }
  return draft;
}

function finish(reader: Reader, draft: Draft): ModsParseResult {
  const result = validateRecord(draft);
  if (result.ok) return { ok: true, record: result.record, warnings: reader.warnings };
  return {
    ok: false,
    errors: result.issues.map((issue) => ({
      path: formatPath(issue.path),
      message: issue.message,
    })),
    warnings: reader.warnings,
  };
}

function documentRoot(xml: string, options: ReadXmlOptions): Element | ModsError[] {
  try {
    const root = readXml(xml, options).documentElement;
    if (root === null) return [{ path: '', message: 'document has no root element' }];
    return root;
  } catch (error) {
    if (error instanceof XmlSecurityError || error instanceof XmlSyntaxError) {
      return [{ path: '', message: `${error.name}: ${error.message}` }];
    }
    throw error;
  }
}

function isMods(element: Element, localName: string): boolean {
  return element.namespaceURI === MODS_NAMESPACE && element.localName === localName;
}

/**
 * Parses a MODS document holding one record (`<mods>`, or a `<modsCollection>` with exactly
 * one `<mods>`).
 */
export function parseMods(xml: string, options: ReadXmlOptions = {}): ModsParseResult {
  const root = documentRoot(xml, options);
  if (Array.isArray(root)) return { ok: false, errors: root, warnings: [] };
  if (isMods(root, 'mods')) {
    const reader = new Reader();
    return finish(reader, readMods(reader, root, '/mods'));
  }
  if (isMods(root, 'modsCollection')) {
    const records = childElements(root).filter((element) => isMods(element, 'mods'));
    const [only] = records;
    if (records.length !== 1 || only === undefined) {
      return {
        ok: false,
        errors: [
          { path: '/modsCollection', message: `expected one mods record, found ${records.length}` },
        ],
        warnings: [],
      };
    }
    const reader = new Reader();
    return finish(reader, readMods(reader, only, '/modsCollection/mods[1]'));
  }
  return {
    ok: false,
    errors: [
      { path: '', message: 'root element must be mods or modsCollection in the MODS v3 namespace' },
    ],
    warnings: [],
  };
}

/** Parses a `<modsCollection>` (or a single `<mods>`) into one result per record. */
export function parseModsCollection(
  xml: string,
  options: ReadXmlOptions = {},
): ModsCollectionParseResult {
  const root = documentRoot(xml, options);
  if (Array.isArray(root)) return { ok: false, errors: root };
  if (isMods(root, 'mods')) {
    const reader = new Reader();
    return { ok: true, records: [finish(reader, readMods(reader, root, '/mods'))] };
  }
  if (!isMods(root, 'modsCollection')) {
    return {
      ok: false,
      errors: [
        {
          path: '',
          message: 'root element must be mods or modsCollection in the MODS v3 namespace',
        },
      ],
    };
  }
  const records: ModsParseResult[] = [];
  let n = 0;
  for (const element of childElements(root)) {
    if (!isMods(element, 'mods')) continue;
    n += 1;
    const reader = new Reader();
    records.push(finish(reader, readMods(reader, element, `/modsCollection/mods[${n}]`)));
  }
  return { ok: true, records };
}
