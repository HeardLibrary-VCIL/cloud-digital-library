import fc from 'fast-check';
import {
  ACCESS_CONDITION_TYPES,
  DIGITAL_ORIGIN,
  NAME_TYPES,
  RIGHTS_STATEMENT_URIS,
  SUBJECT_KINDS,
  TITLE_TYPES,
  TYPE_OF_RESOURCE,
  URL_ACCESS,
  type ModsRecord,
} from '../src/index.js';
import { isXmlSafe } from '../src/xml.js';

/**
 * fast-check generators for valid profile records. Text deliberately over-samples the
 * characters that CSV, the `|`/`;` separators, escaping and XML treat specially.
 */

const TRICKY = [
  'a',
  'b',
  'Z',
  '0',
  '9',
  ' ',
  '|',
  ';',
  '\\',
  ',',
  '"',
  "'",
  '&',
  '<',
  '>',
  '\n',
  '\t',
  '\r',
  'é',
  '日',
  '🏔',
  '\u0085',
  '\u00a0',
  ']]>',
];
const char = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...TRICKY) },
  fc.string({ unit: 'grapheme', maxLength: 1 }),
);

export const text = fc
  .array(char, { minLength: 1, maxLength: 12 })
  .map((chars) => chars.join('').trim())
  .filter((value) => value !== '' && isXmlSafe(value));

const code = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
const relator = fc.stringMatching(/^[a-z]{3}$/);
const uri = fc
  .webUrl({ withQueryParameters: true, withFragments: true })
  .filter((u) => !/\s/.test(u));

const edtf = fc.oneof(
  fc.integer({ min: 1000, max: 2099 }).map(String),
  fc.constantFrom(
    '1985-04-12',
    '1984?',
    '2004-06~',
    '201X',
    '19XX',
    '1964/2008',
    '1985/..',
    '/1990',
    '2001-21',
    'Y170000002',
  ),
);

function opt<T>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> {
  return fc.option(arbitrary, { nil: undefined, freq: 2 });
}

function list<T>(arbitrary: fc.Arbitrary<T>, maxLength = 3): fc.Arbitrary<T[]> {
  return fc.array(arbitrary, { minLength: 1, maxLength });
}

/** Drops undefined members so the value is in canonical form. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

const authority = { authority: opt(code), authorityURI: opt(uri), valueURI: opt(uri) };

const term = fc.record({ value: text, ...authority }).map(compact);

const titleInfo = fc
  .record({
    nonSort: opt(text),
    title: text,
    subTitle: opt(text),
    partNumber: opt(text),
    partName: opt(text),
  })
  .map(compact);

const name = fc
  .record({
    type: opt(fc.constantFrom(...NAME_TYPES)),
    namePart: text,
    role: opt(fc.uniqueArray(relator, { minLength: 1, maxLength: 3 })),
    ...authority,
  })
  .map(compact);

const subject = fc
  .record({
    kind: fc.constantFrom(...SUBJECT_KINDS),
    value: text,
    nameType: opt(fc.constantFrom(...NAME_TYPES)),
    ...authority,
  })
  .map((s) => compact(s.kind === 'name' ? s : { ...s, nameType: undefined }));

const accessCondition = fc
  .record({
    type: fc.constantFrom(...ACCESS_CONDITION_TYPES),
    value: opt(text),
    uri: opt(fc.constantFrom(...RIGHTS_STATEMENT_URIS)),
  })
  .map((a) =>
    compact(a.value === undefined && a.uri === undefined ? { ...a, value: 'Statement' } : a),
  );

function nonEmpty<T extends object>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> {
  return arbitrary.map(compact).map((value) => (Object.keys(value).length > 0 ? value : undefined));
}

export const record: fc.Arbitrary<ModsRecord> = fc
  .record({
    primary: titleInfo,
    others: fc.array(fc.tuple(fc.constantFrom(...TITLE_TYPES), titleInfo), { maxLength: 2 }),
    name: opt(list(name)),
    typeOfResource: opt(list(fc.constantFrom(...TYPE_OF_RESOURCE))),
    genre: opt(list(term)),
    originInfo: opt(
      nonEmpty(
        fc.record({
          dateCreated: opt(edtf),
          dateIssued: opt(edtf),
          place: opt(list(text)),
          publisher: opt(list(text)),
          edition: opt(text),
        }),
      ),
    ),
    language: opt(list(fc.stringMatching(/^[a-z]{3}$/))),
    physicalDescription: opt(
      nonEmpty(
        fc.record({
          extent: opt(list(text)),
          form: opt(list(term)),
          internetMediaType: opt(
            list(fc.constantFrom('image/tiff', 'image/jpeg', 'application/pdf')),
          ),
          digitalOrigin: opt(fc.constantFrom(...DIGITAL_ORIGIN)),
          note: opt(list(text)),
        }),
      ),
    ),
    abstract: opt(list(text)),
    note: opt(list(fc.record({ type: opt(text), value: text }).map(compact))),
    subject: opt(list(subject, 5)),
    relatedItem: opt(
      list(
        fc
          .record({
            type: fc.constant('host' as const),
            title: text,
            identifier: opt(text),
            url: opt(uri),
          })
          .map(compact),
      ),
    ),
    identifier: opt(list(fc.record({ type: opt(text), value: text }).map(compact))),
    location: opt(
      nonEmpty(
        fc.record({
          physicalLocation: opt(text),
          shelfLocator: opt(text),
          url: opt(
            list(
              fc
                .record({
                  value: uri,
                  usage: opt(fc.constant('primary' as const)),
                  access: opt(fc.constantFrom(...URL_ACCESS)),
                  note: opt(text),
                })
                .map(compact),
            ),
          ),
        }),
      ),
    ),
    accessCondition: opt(list(accessCondition)),
  })
  .map(
    ({ primary, others, ...rest }) =>
      compact({
        titleInfo: [primary, ...others.map(([type, title]) => ({ type, ...title }))],
        ...rest,
      }) as ModsRecord,
  );
