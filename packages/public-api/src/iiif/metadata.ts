import type { IiifManifestSource } from '@cdl/db';
import { isRightsUri, type ModsRecord, type TitleInfo } from '@cdl/domain';
import type { LanguageMap, MetadataEntry } from './schemas.js';

/**
 * MODS → IIIF descriptive properties (ADR 0022): `metadata` label/value pairs for display,
 * `summary`, `rights` and `requiredStatement`. Labels are English; record values carry the
 * `none` language because the profile does not record the language of each value.
 */

/**
 * IIIF clients render a value as HTML when it starts with `<` and ends with `>` (Presentation 3
 * §4.4). Catalog text is plain, so such a value is escaped and wrapped in a `<span>`, which
 * clients show as the literal text.
 */
export function plainText(value: string): string {
  if (!/^\s*</.test(value) || !/>\s*$/.test(value)) return value;
  const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<span>${escaped}</span>`;
}

export function none(values: readonly string[]): LanguageMap {
  return { none: values.map(plainText) };
}

export function english(value: string): LanguageMap {
  return { en: [value] };
}

/** "nonSort title: subTitle. partNumber. partName", as `mods_display_title` builds it in SQL. */
export function titleText(title: TitleInfo): string {
  const main = [title.nonSort, title.title].filter((part) => part !== undefined).join(' ');
  const withSub = title.subTitle === undefined ? main : `${main}: ${title.subTitle}`;
  return [withSub, title.partNumber, title.partName]
    .filter((part) => part !== undefined)
    .join('. ');
}

const TITLE_LABELS: Record<NonNullable<TitleInfo['type']>, string> = {
  alternative: 'Alternative title',
  translated: 'Translated title',
  uniform: 'Uniform title',
  abbreviated: 'Abbreviated title',
};

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' });

/** English name of an ISO 639-2/B code (ICU knows the bibliographic codes), else the code. */
export function languageName(code: string): string {
  if (code === 'und') return 'Undetermined';
  try {
    return languageNames.of(code) ?? code;
  } catch {
    return code;
  }
}

const USE_AND_REPRODUCTION = 'use and reproduction';

/**
 * IIIF `rights`: the first rights URI of a use-and-reproduction condition. IIIF requires the
 * URIs as their publishers define them, which is `http` for both vocabularies.
 */
export function rightsOf(mods: ModsRecord): string | undefined {
  const uri = mods.accessCondition?.find(
    (condition) =>
      condition.type === USE_AND_REPRODUCTION &&
      condition.uri !== undefined &&
      isRightsUri(condition.uri),
  )?.uri;
  return uri?.replace(/^https:/, 'http:');
}

/** What a rights URI is called in the coded terms, looked up as stored (`http`). */
function rightsLabel(uri: string, labels: Readonly<Record<string, string>>): string {
  return labels[uri] ?? labels[uri.replace(/^https:/, 'http:')] ?? uri;
}

/**
 * IIIF `requiredStatement`: the use-and-reproduction statements (their text, else the name of
 * their rights URI). Absent when the record states none.
 */
export function requiredStatementOf(
  mods: ModsRecord,
  rightsLabels: Readonly<Record<string, string>>,
): MetadataEntry | undefined {
  const statements = (mods.accessCondition ?? [])
    .filter((condition) => condition.type === USE_AND_REPRODUCTION)
    .map(
      (condition) =>
        condition.value ??
        (condition.uri === undefined ? undefined : rightsLabel(condition.uri, rightsLabels)),
    )
    .filter((value) => value !== undefined);
  if (statements.length === 0) return undefined;
  return { label: english('Rights'), value: none(statements) };
}

function entry(label: string, values: readonly (string | undefined)[]): MetadataEntry[] {
  const present = values.filter((value): value is string => value !== undefined && value !== '');
  return present.length === 0 ? [] : [{ label: english(label), value: none(present) }];
}

/** The `metadata` pairs of a work, in a fixed reading order; empty fields are left out. */
export function manifestMetadata(source: IiifManifestSource): MetadataEntry[] {
  const { mods } = source;
  const origin = mods.originInfo;
  const physical = mods.physicalDescription;
  const subjects = mods.subject ?? [];
  const alternativeTitles = Object.entries(TITLE_LABELS).flatMap(([type, label]) =>
    entry(label, mods.titleInfo.filter((title) => title.type === type).map(titleText)),
  );
  const names = (mods.name ?? []).map((name) => {
    const roles = (name.role ?? []).map((code) => source.relatorLabels[code] ?? code);
    return roles.length === 0 ? name.namePart : `${name.namePart} (${roles.join(', ')})`;
  });
  const access = (mods.accessCondition ?? []).filter(
    (condition) => condition.type !== USE_AND_REPRODUCTION,
  );
  const rights = (mods.accessCondition ?? [])
    .filter((condition) => condition.type === USE_AND_REPRODUCTION && condition.uri !== undefined)
    .map((condition) => rightsLabel(condition.uri ?? '', source.rightsLabels));

  return [
    ...alternativeTitles,
    ...entry('Name', names),
    ...entry('Date created', [origin?.dateCreated]),
    ...entry('Date issued', [origin?.dateIssued]),
    ...entry('Publisher', origin?.publisher ?? []),
    ...entry('Place of origin', origin?.place ?? []),
    ...entry('Edition', [origin?.edition]),
    ...entry('Type', mods.typeOfResource ?? []),
    ...entry(
      'Genre',
      (mods.genre ?? []).map((genre) => genre.value),
    ),
    ...entry(
      'Subject',
      subjects.filter((subject) => subject.kind !== 'geographic').map((subject) => subject.value),
    ),
    ...entry(
      'Place',
      subjects.filter((subject) => subject.kind === 'geographic').map((subject) => subject.value),
    ),
    ...entry('Language', (mods.language ?? []).map(languageName)),
    ...entry('Extent', physical?.extent ?? []),
    ...entry(
      'Form',
      (physical?.form ?? []).map((form) => form.value),
    ),
    ...entry('Physical description', physical?.note ?? []),
    ...entry(
      'Note',
      (mods.note ?? []).map((note) =>
        note.type === undefined ? note.value : `${note.type}: ${note.value}`,
      ),
    ),
    ...entry(
      'Part of',
      (mods.relatedItem ?? []).map((item) => item.title),
    ),
    ...entry('Physical location', [mods.location?.physicalLocation]),
    ...entry('Shelf locator', [mods.location?.shelfLocator]),
    ...entry('Identifier', [
      source.accessionNumber,
      ...(mods.identifier ?? []).map((identifier) =>
        identifier.type === undefined
          ? identifier.value
          : `${identifier.value} (${identifier.type})`,
      ),
    ]),
    ...entry(
      'Collection',
      source.collections.map((collection) => collection.title),
    ),
    ...entry('Rights', rights),
    ...entry(
      'Access',
      access.map((condition) => condition.value ?? condition.uri),
    ),
  ];
}
