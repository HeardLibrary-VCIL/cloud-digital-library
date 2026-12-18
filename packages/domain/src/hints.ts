import { isEdtf } from './edtf.js';
import {
  ACCESS_CONDITION_TYPES,
  DIGITAL_ORIGIN,
  isRightsUri,
  NAME_TYPES,
  RELATED_ITEM_TYPES,
  RIGHTS_STATEMENT_IDS,
  SUBJECT_KINDS,
  TITLE_TYPES,
  TYPE_OF_RESOURCE,
  URL_ACCESS,
  URL_USAGE,
} from './vocab.js';

/**
 * Fix-it hints for values a sheet cell gives in a form the profile refuses (ADR 0056): the value
 * the cataloger most likely meant, so a message can say `did you mean "1898~"?`. Each function
 * returns `undefined` rather than guess when the value does not match a known pattern, and never
 * returns a value the profile would refuse.
 */

const pad = (n: string) => n.padStart(2, '0');

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const;

function month(name: string): string | undefined {
  const index = MONTHS.indexOf(name.slice(0, 3).toLowerCase() as (typeof MONTHS)[number]);
  return index === -1 ? undefined : pad(String(index + 1));
}

/** Words catalogers use for an approximate date (`c1898`, `ca. 1898`, `circa 1898`). */
const APPROXIMATE = String.raw`(?:c\.?|ca\.?|circa|approx\.?|approximately|about|around)\s*`;

/**
 * The EDTF date a cataloging-style or spreadsheet date stands for: `c1898` → `1898~`,
 * `[1929]` → `1929?` (a supplied date), `[ca. 1929?]` → `1929%`, `2/22/1912` → `1912-02-22` (US
 * order), `Feb. 22, 1912` → `1912-02-22`, `1920s` → `192X`, `1920-1929` → `1920/1929`,
 * `1912-2-5` → `1912-02-05`.
 */
export function edtfSuggestion(value: string): string | undefined {
  const text = value.trim().replace(/\s+/g, ' ');
  const candidate = edtfCandidate(text);
  return candidate !== undefined && candidate !== text && isEdtf(candidate) ? candidate : undefined;
}

function edtfCandidate(text: string): string | undefined {
  let m = new RegExp(String.raw`^\[?${APPROXIMATE}(\d{4})(\?)?\]?$`, 'i').exec(text);
  if (m?.[1] !== undefined) return `${m[1]}${m[2] !== undefined ? '%' : '~'}`;
  m = /^\[(\d{4})\??\]$/.exec(text) ?? /^(\d{4}) ?\?$/.exec(text);
  if (m?.[1] !== undefined) return `${m[1]}?`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined) {
    return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
  }
  m = /^(\d{1,2})\/(\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined) return `${m[2]}-${pad(m[1])}`;
  m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined) {
    return `${m[1]}-${pad(m[2])}${m[3] !== undefined ? `-${pad(m[3])}` : ''}`;
  }
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined) {
    const mm = month(m[1]);
    return mm !== undefined ? `${m[3]}-${mm}-${pad(m[2])}` : undefined;
  }
  m = /^(\d{1,2}) ([A-Za-z]{3,9})\.? (\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined) {
    const mm = month(m[2]);
    return mm !== undefined ? `${m[3]}-${mm}-${pad(m[1])}` : undefined;
  }
  m = /^([A-Za-z]{3,9})\.?,? (\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined) {
    const mm = month(m[1]);
    return mm !== undefined ? `${m[2]}-${mm}` : undefined;
  }
  m = /^(\d{3})0'?s$/.exec(text);
  if (m?.[1] !== undefined) return `${m[1]}X`;
  m = /^(\d{4}) ?(?:-|–|—| to ) ?(\d{4})$/.exec(text);
  if (m?.[1] !== undefined && m[2] !== undefined) return `${m[1]}/${m[2]}`;
  return undefined;
}

/** ISO 639-2/B codes by English language name and by ISO 639-1 code. */
const LANGUAGE_CODES: Readonly<Record<string, string>> = {
  english: 'eng',
  spanish: 'spa',
  french: 'fre',
  german: 'ger',
  italian: 'ita',
  portuguese: 'por',
  greek: 'gre',
  'greek, modern (1453-)': 'gre',
  russian: 'rus',
  japanese: 'jpn',
  chinese: 'chi',
  korean: 'kor',
  arabic: 'ara',
  hebrew: 'heb',
  latin: 'lat',
  dutch: 'dut',
  polish: 'pol',
  swedish: 'swe',
  norwegian: 'nor',
  danish: 'dan',
  czech: 'cze',
  hungarian: 'hun',
  vietnamese: 'vie',
  navajo: 'nav',
  en: 'eng',
  es: 'spa',
  fr: 'fre',
  de: 'ger',
  it: 'ita',
  pt: 'por',
  el: 'gre',
  ru: 'rus',
  ja: 'jpn',
  zh: 'chi',
  ko: 'kor',
  ar: 'ara',
  he: 'heb',
  la: 'lat',
  nl: 'dut',
  pl: 'pol',
  sv: 'swe',
  no: 'nor',
  da: 'dan',
  cs: 'cze',
  hu: 'hun',
  vi: 'vie',
  nv: 'nav',
  // ISO 639-2/T codes where the bibliographic code differs.
  fra: 'fre',
  deu: 'ger',
  ell: 'gre',
  zho: 'chi',
  nld: 'dut',
  ces: 'cze',
};

/**
 * The ISO 639-2/B code of a language name, an ISO 639-1 or 639-2/T code, an upper-case code or
 * an id.loc.gov iso639-2 URI: `English` → `eng`, `en` → `eng`, `fra` → `fre`, `ENG` → `eng`.
 */
export function languageCodeFor(value: string): string | undefined {
  const text = value.trim();
  const uri = /^https?:\/\/id\.loc\.gov\/vocabulary\/iso639-2\/([a-z]{3})$/i.exec(text)?.[1];
  if (uri !== undefined) return uri.toLowerCase();
  const lower = text.toLowerCase();
  const code = LANGUAGE_CODES[lower] ?? (/^[a-z]{3}$/.test(lower) ? lower : undefined);
  return code !== undefined && code !== text ? code : undefined;
}

/**
 * The accepted form of a rights URI written another way: rightsstatements.org with `https`,
 * `www.`, `/page/` or without its version or trailing slash, or a bare statement id (`NoC-US`),
 * becomes `http://rightsstatements.org/vocab/NoC-US/1.0/`; a Creative Commons license with
 * `www.`, without its trailing slash or with `legalcode` or `deed.en` after it becomes the
 * license URI itself.
 */
export function rightsUriSuggestion(value: string): string | undefined {
  const text = value.trim();
  const id = (name: string) =>
    RIGHTS_STATEMENT_IDS.find((known) => known.toLowerCase() === name.toLowerCase());
  const statement =
    /^(?:https?:\/\/)?(?:www\.)?rightsstatements\.org\/(?:vocab|page|data)\/([A-Za-z-]+)(?:\/[\d.]*)?\/?(?:\?.*)?$/i.exec(
      text,
    )?.[1] ?? (/^[A-Za-z]+(?:-[A-Za-z]+)*$/.test(text) ? text : undefined);
  const known = statement !== undefined ? id(statement) : undefined;
  const candidate =
    known !== undefined ? `http://rightsstatements.org/vocab/${known}/1.0/` : ccLicense(text);
  return candidate !== undefined && candidate !== text && isRightsUri(candidate)
    ? candidate
    : undefined;
}

function ccLicense(text: string): string | undefined {
  const m =
    /^(https?):\/\/(?:www\.)?creativecommons\.org\/(licenses\/[a-z-]+\/[0-9.]+|publicdomain\/(?:zero|mark)\/1\.0)(?:\/.*)?$/i.exec(
      text,
    );
  return m?.[1] !== undefined && m[2] !== undefined
    ? `${m[1].toLowerCase()}://creativecommons.org/${m[2].toLowerCase()}/`
    : undefined;
}

/** The controlled values of each profile column that takes one, by CSV header. */
export const COLUMN_VOCABULARIES: Readonly<Record<string, readonly string[]>> = {
  'titleInfo.type': TITLE_TYPES,
  'name.type': NAME_TYPES,
  typeOfResource: TYPE_OF_RESOURCE,
  'physicalDescription.digitalOrigin': DIGITAL_ORIGIN,
  'subject.kind': SUBJECT_KINDS,
  'subject.nameType': NAME_TYPES,
  'relatedItem.type': RELATED_ITEM_TYPES,
  'location.url.usage': URL_USAGE,
  'location.url.access': URL_ACCESS,
  'accessCondition.type': ACCESS_CONDITION_TYPES,
};

/** Lower case, with spaces, hyphens and other punctuation squeezed out, for loose comparison. */
function squeeze(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The vocabulary value a value differs from only in case, spacing or punctuation. */
export function vocabularySuggestion(values: readonly string[], value: string): string | undefined {
  const key = squeeze(value);
  return key === '' ? undefined : values.find((known) => squeeze(known) === key && known !== value);
}

/** Edit distance between two strings (Levenshtein), stopping early above `limit`. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const next = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
      current.push(next);
      best = Math.min(best, next);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length] ?? limit + 1;
}

/** Group members a header naming only the group most likely means (`subject` → `subject.value`). */
const MAIN_FIELDS = ['value', 'title', 'namePart'];

/**
 * The known columns an unknown header most likely means: the same name in another case or with
 * other punctuation (`titleinfo.title`, `Work Accession Number`), the last part of a profile
 * column (`Title` → `titleInfo.title` or `relatedItem.title`; not when more than three columns
 * share it, as `type` does), a group's main column (`Subject` → `subject.value`), or a near
 * spelling (`langauge` → `language`). `known` is in profile order, so the first of several
 * matches is the most common column. Empty when nothing is close.
 */
export function columnSuggestions(header: string, known: readonly string[]): readonly string[] {
  const key = squeeze(header);
  if (key === '') return [];
  const exact = known.find((column) => squeeze(column) === key);
  if (exact !== undefined) return [exact];
  const last = known.filter((column) => squeeze(column.split('.').at(-1) ?? '') === key);
  if (last.length > 0 && last.length <= 3) return last;
  const group = known.filter((column) => squeeze(column.split('.')[0] ?? '') === key);
  const main = group.find((column) => MAIN_FIELDS.includes(column.split('.').at(-1) ?? ''));
  if (main !== undefined) return [main];
  if (group[0] !== undefined) return [group[0]];
  const limit = Math.max(2, Math.floor(key.length / 5));
  let best: { column: string; d: number } | undefined;
  for (const column of known) {
    const d = distance(key, squeeze(column), limit);
    if (d <= limit && (best === undefined || d < best.d)) best = { column, d };
  }
  return best !== undefined ? [best.column] : [];
}

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
export function quotedChoices(values: readonly string[]): string {
  const quoted = values.map((value) => `"${value}"`);
  return quoted.length <= 1
    ? (quoted[0] ?? '')
    : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1) ?? ''}`;
}
