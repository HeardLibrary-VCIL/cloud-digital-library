import type { ModsRecord, Subject, Term } from './profile.js';
import {
  LANGUAGE_AUTHORITY,
  MODS_NAMESPACE,
  MODS_SCHEMA_LOCATION,
  MODS_VERSION,
  RELATOR_AUTHORITY,
  RELATOR_AUTHORITY_URI,
  relatorUri,
  XLINK_NAMESPACE,
  XSI_NAMESPACE,
} from './vocab.js';
import { renderXml, type XmlNode } from './xml.js';

/**
 * Deterministic MODS 3.8 serializer: the same record always yields the same bytes. Elements
 * follow the profile's field order, attributes a fixed order, two-space indentation, LF
 * line ends and a trailing newline.
 */

function leaf(name: string, text: string | undefined, attrs?: Attrs): XmlNode[] {
  if (text === undefined) return [];
  return attrs === undefined ? [{ name, text }] : [{ name, text, attrs }];
}

type Attrs = NonNullable<XmlNode['attrs']>;

function authorityAttrs(value: Pick<Term, 'authority' | 'authorityURI' | 'valueURI'>): Attrs {
  return [
    ['authority', value.authority],
    ['authorityURI', value.authorityURI],
    ['valueURI', value.valueURI],
  ];
}

function subjectNode(subject: Subject): XmlNode {
  const component: XmlNode =
    subject.kind === 'name'
      ? {
          name: 'name',
          attrs: [['type', subject.nameType]],
          children: [{ name: 'namePart', text: subject.value }],
        }
      : { name: subject.kind, text: subject.value };
  return { name: 'subject', attrs: authorityAttrs(subject), children: [component] };
}

/** The `<mods>` element tree for a record (validated by the caller). */
export function modsNode(record: ModsRecord, options: { readonly root?: boolean } = {}): XmlNode {
  const children: XmlNode[] = [];

  for (const title of record.titleInfo) {
    children.push({
      name: 'titleInfo',
      attrs: [['type', title.type]],
      children: [
        ...leaf('nonSort', title.nonSort),
        ...leaf('title', title.title),
        ...leaf('subTitle', title.subTitle),
        ...leaf('partNumber', title.partNumber),
        ...leaf('partName', title.partName),
      ],
    });
  }

  for (const name of record.name ?? []) {
    children.push({
      name: 'name',
      attrs: [['type', name.type], ...authorityAttrs(name)],
      children: [
        { name: 'namePart', text: name.namePart },
        ...(name.role ?? []).map((code): XmlNode => ({
          name: 'role',
          children: [
            {
              name: 'roleTerm',
              attrs: [
                ['type', 'code'],
                ['authority', RELATOR_AUTHORITY],
                ['authorityURI', RELATOR_AUTHORITY_URI],
                ['valueURI', relatorUri(code)],
              ],
              text: code,
            },
          ],
        })),
      ],
    });
  }

  for (const type of record.typeOfResource ?? []) {
    children.push({ name: 'typeOfResource', text: type });
  }

  for (const genre of record.genre ?? []) {
    children.push({ name: 'genre', attrs: authorityAttrs(genre), text: genre.value });
  }

  const origin = record.originInfo;
  if (origin !== undefined) {
    const keyDate = origin.dateCreated !== undefined ? 'dateCreated' : 'dateIssued';
    const date = (name: 'dateCreated' | 'dateIssued'): XmlNode[] =>
      leaf(name, origin[name], [
        ['encoding', 'edtf'],
        ['keyDate', keyDate === name ? 'yes' : undefined],
      ]);
    children.push({
      name: 'originInfo',
      children: [
        ...(origin.place ?? []).map((place): XmlNode => ({
          name: 'place',
          children: [{ name: 'placeTerm', attrs: [['type', 'text']], text: place }],
        })),
        ...(origin.publisher ?? []).flatMap((publisher) => leaf('publisher', publisher)),
        ...date('dateCreated'),
        ...date('dateIssued'),
        ...leaf('edition', origin.edition),
      ],
    });
  }

  for (const code of record.language ?? []) {
    children.push({
      name: 'language',
      children: [
        {
          name: 'languageTerm',
          attrs: [
            ['type', 'code'],
            ['authority', LANGUAGE_AUTHORITY],
          ],
          text: code,
        },
      ],
    });
  }

  const physical = record.physicalDescription;
  if (physical !== undefined) {
    children.push({
      name: 'physicalDescription',
      children: [
        ...(physical.form ?? []).map((form): XmlNode => ({
          name: 'form',
          attrs: authorityAttrs(form),
          text: form.value,
        })),
        ...(physical.extent ?? []).flatMap((extent) => leaf('extent', extent)),
        ...(physical.internetMediaType ?? []).flatMap((type) => leaf('internetMediaType', type)),
        ...leaf('digitalOrigin', physical.digitalOrigin),
        ...(physical.note ?? []).flatMap((note) => leaf('note', note)),
      ],
    });
  }

  for (const abstract of record.abstract ?? []) children.push({ name: 'abstract', text: abstract });

  for (const note of record.note ?? []) {
    children.push({ name: 'note', attrs: [['type', note.type]], text: note.value });
  }

  for (const subject of record.subject ?? []) children.push(subjectNode(subject));

  for (const item of record.relatedItem ?? []) {
    children.push({
      name: 'relatedItem',
      attrs: [['type', item.type]],
      children: [
        { name: 'titleInfo', children: [{ name: 'title', text: item.title }] },
        ...leaf('identifier', item.identifier),
        ...(item.url === undefined
          ? []
          : [{ name: 'location', children: [{ name: 'url', text: item.url }] }]),
      ],
    });
  }

  for (const identifier of record.identifier ?? []) {
    children.push({
      name: 'identifier',
      attrs: [['type', identifier.type]],
      text: identifier.value,
    });
  }

  const location = record.location;
  if (location !== undefined) {
    children.push({
      name: 'location',
      children: [
        ...leaf('physicalLocation', location.physicalLocation),
        ...leaf('shelfLocator', location.shelfLocator),
        ...(location.url ?? []).map((url): XmlNode => ({
          name: 'url',
          attrs: [
            ['usage', url.usage],
            ['access', url.access],
            ['note', url.note],
          ],
          text: url.value,
        })),
      ],
    });
  }

  for (const condition of record.accessCondition ?? []) {
    const node: XmlNode = {
      name: 'accessCondition',
      attrs: [
        ['type', condition.type],
        ['xlink:href', condition.uri],
      ],
    };
    children.push(condition.value === undefined ? node : { ...node, text: condition.value });
  }

  const rootAttrs: Attrs =
    options.root === false
      ? []
      : [
          ['xmlns', MODS_NAMESPACE],
          ['xmlns:xlink', XLINK_NAMESPACE],
          ['xmlns:xsi', XSI_NAMESPACE],
          ['xsi:schemaLocation', `${MODS_NAMESPACE} ${MODS_SCHEMA_LOCATION}`],
        ];
  return { name: 'mods', attrs: [...rootAttrs, ['version', MODS_VERSION]], children };
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Serializes one record as a standalone MODS 3.8 document. */
export function toModsXml(record: ModsRecord): string {
  return DECLARATION + renderXml(modsNode(record));
}

/** Serializes records as a `<modsCollection>` document. */
export function toModsCollectionXml(records: readonly ModsRecord[]): string {
  const collection: XmlNode = {
    name: 'modsCollection',
    attrs: [
      ['xmlns', MODS_NAMESPACE],
      ['xmlns:xlink', XLINK_NAMESPACE],
      ['xmlns:xsi', XSI_NAMESPACE],
      ['xsi:schemaLocation', `${MODS_NAMESPACE} ${MODS_SCHEMA_LOCATION}`],
    ],
    children: records.map((record) => modsNode(record, { root: false })),
  };
  return DECLARATION + renderXml(collection);
}
