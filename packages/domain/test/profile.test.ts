import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  formatPath,
  MODS_PROFILE_ID,
  profileJsonSchema,
  recordYearRange,
  validateRecord,
  type ModsRecord,
} from '../src/index.js';
import { GOLDEN, goldenRecord } from './support.js';

const minimal: ModsRecord = { titleInfo: [{ title: 'Untitled' }] };

function issuesOf(value: unknown): string[] {
  const result = validateRecord(value);
  return result.ok
    ? []
    : result.issues.map((issue) => `${formatPath(issue.path)}: ${issue.message}`);
}

describe('profile validation', () => {
  it.each(GOLDEN)('accepts the %s golden record', (name) => {
    expect(issuesOf(goldenRecord(name))).toStrictEqual([]);
  });

  it.each([
    ['no title', {}, /^titleInfo: /],
    ['an empty titleInfo list', { titleInfo: [] }, /^titleInfo: /],
    [
      'no primary title',
      { titleInfo: [{ type: 'alternative', title: 'x' }] },
      /exactly one primary title.*found 0/,
    ],
    [
      'two primary titles',
      { titleInfo: [{ title: 'a' }, { title: 'b' }] },
      /exactly one primary title.*found 2/,
    ],
    [
      'an empty string',
      { titleInfo: [{ title: '' }] },
      /^titleInfo\[1\]\.title: must be non-empty/,
    ],
    ['untrimmed text', { titleInfo: [{ title: 'x ' }] }, /leading or trailing whitespace/],
    ['a control character', { titleInfo: [{ title: 'a\u0001b' }] }, /XML cannot represent/],
    ['a lone surrogate', { titleInfo: [{ title: 'a\uD800b' }] }, /XML cannot represent/],
    ['an unknown key', { ...minimal, colour: 'red' }, /Unrecognized key/],
    [
      'an unknown nested key',
      { titleInfo: [{ title: 'x', lang: 'en' }] },
      /^titleInfo\[1\]: Unrecognized key/,
    ],
    [
      'an explicit undefined',
      { titleInfo: [{ title: 'x', type: undefined }] },
      /^titleInfo\[1\]\.type: /,
    ],
    [
      'an invalid EDTF date',
      { ...minimal, originInfo: { dateCreated: 'ca. 1890' } },
      /^originInfo\.dateCreated: must be an EDTF/,
    ],
    [
      'an empty originInfo',
      { ...minimal, originInfo: {} },
      /^originInfo: must have at least one value/,
    ],
    ['an empty list', { ...minimal, abstract: [] }, /^abstract: /],
    [
      'a bad relator code',
      { ...minimal, name: [{ namePart: 'x', role: ['photographer'] }] },
      /^name\[1\]\.role\[1\]: must be a three-letter MARC relator/,
    ],
    [
      'a bad language code',
      { ...minimal, language: ['en'] },
      /^language\[1\]: must be an ISO 639-2\/B/,
    ],
    [
      'an unknown typeOfResource',
      { ...minimal, typeOfResource: ['photo'] },
      /^typeOfResource\[1\]: /,
    ],
    [
      'a non-http URI',
      { ...minimal, genre: [{ value: 'x', valueURI: 'urn:x:y' }] },
      /^genre\[1\]\.valueURI: must be an http/,
    ],
    [
      'a URI with spaces',
      { ...minimal, genre: [{ value: 'x', valueURI: 'http://a b' }] },
      /^genre\[1\]\.valueURI: /,
    ],
    [
      'nameType on a topic',
      { ...minimal, subject: [{ kind: 'topic', value: 'x', nameType: 'personal' }] },
      /^subject\[1\]\.nameType: nameType applies only to name subjects/,
    ],
    [
      'an empty access condition',
      { ...minimal, accessCondition: [{ type: 'use and reproduction' }] },
      /^accessCondition\[1\]: needs a statement, a URI or both/,
    ],
    [
      'a non-rights URI',
      {
        ...minimal,
        accessCondition: [{ type: 'use and reproduction', uri: 'https://example.org/rights' }],
      },
      /^accessCondition\[1\]\.uri: must be a rightsstatements\.org/,
    ],
    [
      'a deprecated url usage',
      { ...minimal, location: { url: [{ value: 'https://x.org', usage: 'primary display' }] } },
      /^location\.url\[1\]\.usage: /,
    ],
    [
      'too many repeats',
      { ...minimal, abstract: Array.from({ length: 501 }, () => 'x') },
      /^abstract: /,
    ],
  ])('rejects %s', (_label, value, expected) => {
    const issues = issuesOf(value);
    expect(
      issues.some((issue) => expected.test(issue)),
      issues.join('\n'),
    ).toBe(true);
  });

  it('accepts creativecommons.org and rightsstatements.org rights URIs', () => {
    for (const uri of [
      'https://creativecommons.org/licenses/by/4.0/',
      'http://creativecommons.org/publicdomain/zero/1.0/',
      'http://rightsstatements.org/vocab/UND/1.0/',
    ]) {
      expect(
        issuesOf({ ...minimal, accessCondition: [{ type: 'use and reproduction', uri }] }),
      ).toStrictEqual([]);
    }
  });

  it('accepts any URI for a restriction on access', () => {
    const value = {
      ...minimal,
      accessCondition: [{ type: 'restriction on access', uri: 'https://example.org/policy' }],
    };
    expect(issuesOf(value)).toStrictEqual([]);
  });
});

describe('recordYearRange', () => {
  const withDates = (originInfo: ModsRecord['originInfo']): ModsRecord =>
    originInfo === undefined ? minimal : { ...minimal, originInfo };

  it.each([
    ['no dates', undefined, undefined],
    ['only a place', { place: ['Boulder'] }, undefined],
    ['dateCreated', { dateCreated: '1923-04' }, { start: 1923, end: 1923 }],
    ['dateIssued', { dateIssued: '192X' }, { start: 1920, end: 1929 }],
    [
      'the union of both',
      { dateCreated: '1950', dateIssued: '1923/1925' },
      { start: 1923, end: 1950 },
    ],
    ['an open start', { dateCreated: '../1923', dateIssued: '1960' }, { start: null, end: 1960 }],
    ['an open end', { dateCreated: '1923/..' }, { start: 1923, end: null }],
  ] satisfies [string, ModsRecord['originInfo'], unknown][])(
    'handles %s',
    (_name, originInfo, expected) => {
      expect(recordYearRange(withDates(originInfo))).toStrictEqual(expected);
    },
  );
});

describe('profile JSON Schema', () => {
  const committed: unknown = JSON.parse(
    readFileSync(new URL('../schema/mods-profile.schema.json', import.meta.url), 'utf8'),
  );

  it('is up to date with src/profile.ts (run `npm run emit-schema -w @cdl/domain`)', () => {
    expect(committed).toStrictEqual(profileJsonSchema());
  });

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  ajv.addFormat('uri', true);
  ajv.addFormat('edtf', true);
  const validate = ajv.compile(committed as object);

  it('is a valid draft 2020-12 schema with the profile id', () => {
    expect((committed as { $id: string }).$id).toBe(MODS_PROFILE_ID);
  });

  it.each(GOLDEN)('accepts the %s golden record', (name) => {
    expect(validate(goldenRecord(name)), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    ['no title', {}],
    ['an unknown key', { ...minimal, colour: 'red' }],
    ['a wrong enum', { ...minimal, typeOfResource: ['photo'] }],
    ['untrimmed text', { titleInfo: [{ title: ' x' }] }],
    ['a bad relator code', { ...minimal, name: [{ namePart: 'x', role: ['photographer'] }] }],
  ])('rejects %s, like validateRecord', (_label, value) => {
    expect(validate(value)).toBe(false);
    expect(validateRecord(value).ok).toBe(false);
  });
});
