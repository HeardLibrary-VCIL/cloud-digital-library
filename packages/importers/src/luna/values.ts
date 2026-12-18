import { isEdtf, TYPE_OF_RESOURCE, type Term } from '@cdl/domain';

/**
 * Value conversions from LUNA's cataloging conventions to the MODS profile's: dates to EDTF,
 * role terms to MARC relator codes, authority URIs to authority codes, language names to
 * ISO 639-2/B, rights statement texts to their URIs. Each returns `undefined` for a value it
 * cannot convert, so the caller reports it instead of guessing.
 */

/** Trims and turns CRLF and CR into LF (XML would, so MODS round trips keep the text). */
export function clean(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim();
}

/** Windows-1252 characters outside Latin-1, by the byte they stand for. */
const CP1252: Readonly<Record<string, number>> = Object.fromEntries(
  Array.from('€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ').map((c, i) => [
    c,
    0x80 + i,
  ]),
);
/** A run of characters that UTF-8 read as Windows-1252 turns text into ("â€œ", "Ã©"). */
const MOJIBAKE =
  /[\u00c2-\u00f4][\u0080-\u00bf€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]+(?:[\u00c2-\u00f4]?[\u0080-\u00bf€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]+)*/g;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Repairs UTF-8 text that was once decoded as Windows-1252 (`â€œin and outâ€\u009d` ->
 * `“in and out”`): each suspicious run is turned back into bytes and decoded as UTF-8, and kept
 * as it is when that is not valid UTF-8, repeatedly for text mangled more than once. Text without
 * such runs is returned unchanged.
 */
export function repairMojibake(text: string): string {
  // Text mangled twice (`dÃƒÂ©tente`) needs two passes.
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = repairOnce(current);
    if (next === current) return current;
    current = next;
  }
  return current;
}

function repairOnce(text: string): string {
  return text.replace(MOJIBAKE, (run) => {
    const bytes = Array.from(run).map((c) => CP1252[c] ?? c.charCodeAt(0));
    if (bytes.some((b) => b > 0xff)) return run;
    try {
      return UTF8.decode(new Uint8Array(bytes));
    } catch {
      return run;
    }
  });
}

export function isHttpUri(value: string): boolean {
  return /^https?:\/\/\S+$/.test(value) && URL.canParse(value);
}

const pad = (n: string) => n.padStart(2, '0');

/**
 * A LUNA date as EDTF: `1931`, `1931-08-12`, US `8/12/1931`, and `[1929]` (a date supplied by
 * the cataloger, kept as uncertain: `1929?`). `Undated` and anything else give `undefined`.
 */
export function toEdtf(value: string): string | undefined {
  const text = clean(value);
  let match = /^\[(\d{4})\]$/.exec(text);
  if (match?.[1] !== undefined) return `${match[1]}?`;
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
    const edtf = `${match[3]}-${pad(match[1])}-${pad(match[2])}`;
    return isEdtf(edtf) ? edtf : undefined;
  }
  return isEdtf(text) ? text : undefined;
}

export const RELATORS_URI = 'http://id.loc.gov/vocabulary/relators/';

/** Role terms found in LUNA exports (lowercased, as typed, typos included) -> MARC relator. */
const RELATOR_BY_TERM: Readonly<Record<string, string>> = {
  author: 'aut',
  authors: 'aut',
  compiler: 'com',
  compilers: 'com',
  interviewee: 'ive',
  interviewees: 'ive',
  interviewer: 'ivr',
  interviewers: 'ivr',
  moderator: 'mod',
  panelist: 'pan',
  photographer: 'pht',
  photographers: 'pht',
  photgraphers: 'pht',
  printer: 'prt',
  printers: 'prt',
  'printers (people)': 'prt',
  publisher: 'pbl',
  publishers: 'pbl',
  speaker: 'spk',
};

/** A MARC relator code from a relator URI or a role term. */
export function toRelator(value: string): string | undefined {
  const text = clean(value);
  if (text.startsWith(RELATORS_URI)) {
    const code = text.slice(RELATORS_URI.length).replace(/\/$/, '');
    return /^[a-z]{3}$/.test(code) ? code : undefined;
  }
  return RELATOR_BY_TERM[text.toLowerCase()];
}

/** Authority URIs by prefix -> the MODS authority code. */
const AUTHORITIES: readonly (readonly [RegExp, string])[] = [
  [/^https?:\/\/id\.loc\.gov\/authorities\/subjects\//, 'lcsh'],
  [/^https?:\/\/id\.loc\.gov\/authorities\/names\//, 'naf'],
  [/^https?:\/\/id\.loc\.gov\/authorities\/genreForms\//, 'lcgft'],
  [/^https?:\/\/id\.worldcat\.org\/fast\//, 'fast'],
  [/^https?:\/\/vocab\.getty\.edu\/aat\//, 'aat'],
  [/^https?:\/\/vocab\.getty\.edu\/tgn\//, 'tgn'],
  [/^https?:\/\/viaf\.org\/viaf\//, 'viaf'],
  [/^https:\/\/edits\.nationalmap\.gov\/apps\/gaz-domestic\//, 'gnis'],
];

/** The GNIS (Geographic Names Information System) feature page for a feature id. */
export function gnisUri(id: string): string {
  return `https://edits.nationalmap.gov/apps/gaz-domestic/public/summary/${id}`;
}

/** Codes LUNA writes for "no authority", typos included. */
const LOCAL = new Set(['local', 'lcoal']);

export interface Authority {
  readonly authority?: string;
  readonly valueURI?: string;
}

/**
 * What a LUNA "authority" or "URI" cell says: an authority URI (Getty's `/page/` URLs become
 * their linked-data URIs, `ttp://` is repaired), `GNIS: <id>`, or `local`. `undefined` when it
 * is none of these.
 */
export function toAuthority(value: string): Authority | undefined {
  const text = clean(value);
  if (text === '') return {};
  if (LOCAL.has(text.toLowerCase())) return { authority: 'local' };
  const gnis = /^GNIS:\s*(\d+)$/i.exec(text);
  if (gnis?.[1] !== undefined) return { authority: 'gnis', valueURI: gnisUri(gnis[1]) };
  // A URI that lost its first letter (`ttp://...`) is repaired.
  const repaired = /^ttps?:\/\//.test(text) ? `h${text}` : text;
  if (!isHttpUri(repaired)) return undefined;
  const uri = repaired.replace(/^(https?:\/\/vocab\.getty\.edu\/)page\//, '$1');
  const authority = AUTHORITIES.find(([prefix]) => prefix.test(uri))?.[1];
  return { ...(authority !== undefined ? { authority } : {}), valueURI: uri };
}

/** A term (genre, form) with what its authority cell says. */
export function toTerm(value: string, authority: Authority): Term {
  return { value: clean(value), ...authority };
}

/** ISO 639-2/B codes by English language name and by ISO 639-1 code. */
const LANGUAGES: Readonly<Record<string, string>> = {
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
};

/**
 * An ISO 639-2/B code from a language name, an ISO 639-2 or 639-1 code or an id.loc.gov
 * iso639-2 / iso639-1 URI.
 */
export function toLanguage(value: string): string | undefined {
  const text = clean(value);
  const uri = /^https?:\/\/id\.loc\.gov\/vocabulary\/iso639-([12])\/([a-z]{2,3})$/.exec(text);
  if (uri?.[1] === '2' && uri[2]?.length === 3) return uri[2];
  if (uri?.[1] === '1' && uri[2] !== undefined) return LANGUAGES[uri[2]];
  if (/^[a-z]{3}$/.test(text)) return text;
  return LANGUAGES[text.toLowerCase()];
}

/** rightsstatements.org statements, recognised by how their text begins. */
const RIGHTS_BY_TEXT: readonly (readonly [string, string])[] = [
  [
    'This Item is protected by copyright and/or related rights. You are free to use this Item in any way that is permitted by the copyright and related rights legislation that applies to your use.',
    'http://rightsstatements.org/vocab/InC/1.0/',
  ],
  [
    'The organization that has made the Item available believes that the Item is in the Public Domain under the laws of the United States',
    'http://rightsstatements.org/vocab/NoC-US/1.0/',
  ],
];

/** The rightsstatements.org URI whose text a rights cell quotes. */
export function rightsUriOf(text: string): string | undefined {
  const value = clean(text).replace(/\s+/g, ' ');
  return RIGHTS_BY_TEXT.find(([start]) => value.startsWith(start))?.[1];
}

/** Rights URIs as the profile accepts them: rightsstatements.org URIs end in `/1.0/`. */
export function normalizeRightsUri(uri: string): string {
  const match = /^https?:\/\/rightsstatements\.org\/(?:vocab|page)\/([A-Za-z-]+)\/1\.0\/?$/.exec(
    clean(uri),
  );
  return match?.[1] !== undefined
    ? `http://rightsstatements.org/vocab/${match[1]}/1.0/`
    : clean(uri);
}

type ResourceType = (typeof TYPE_OF_RESOURCE)[number];

/** id.loc.gov resource types (https://id.loc.gov/vocabulary/resourceTypes) -> typeOfResource. */
const RESOURCE_TYPES: Readonly<Record<string, ResourceType>> = {
  img: 'still image',
  aud: 'sound recording',
  aum: 'sound recording-musical',
  aun: 'sound recording-nonmusical',
  mov: 'moving image',
  txt: 'text',
  car: 'cartographic',
  not: 'notated music',
  art: 'three dimensional object',
  mul: 'software, multimedia',
  mix: 'mixed material',
};

/** A typeOfResource from an id.loc.gov resource type URI or a label (`Still image`, `Sound`). */
export function toTypeOfResource(value: string): ResourceType | undefined {
  const text = clean(value);
  const uri = /^https?:\/\/id\.loc\.gov\/vocabulary\/resourceTypes\/([a-z]{3})$/.exec(text);
  if (uri?.[1] !== undefined) return RESOURCE_TYPES[uri[1]];
  const label = text.toLowerCase();
  if (label === 'sound') return 'sound recording';
  return TYPE_OF_RESOURCE.find((type) => type === label);
}

/** Media types as typed in LUNA (`image/jpg`, `audio/mp3`) -> registered ones. */
export function toMediaType(value: string): string | undefined {
  const text = clean(value).toLowerCase();
  const fixed = { 'image/jpg': 'image/jpeg', 'audio/mp3': 'audio/mpeg' }[text] ?? text;
  return /^[a-z]+\/[a-z0-9.+-]+$/.test(fixed) ? fixed : undefined;
}

/** A file name without its extension: `cwa_57-1.mp3` -> `cwa_57-1`. */
export function stem(filename: string): string {
  return clean(filename).replace(/\.[A-Za-z0-9]{1,5}$/, '');
}
