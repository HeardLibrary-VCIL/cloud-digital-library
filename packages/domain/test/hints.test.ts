import { describe, expect, it } from 'vitest';
import {
  columnSuggestions,
  edtfSuggestion,
  isEdtf,
  languageCodeFor,
  PROFILE_COLUMNS,
  quotedChoices,
  rightsUriSuggestion,
  TITLE_TYPES,
  vocabularySuggestion,
} from '../src/index.js';

describe('EDTF suggestions', () => {
  it.each([
    ['c1898', '1898~'],
    ['ca. 1898', '1898~'],
    ['circa 1898', '1898~'],
    ['[1929]', '1929?'],
    ['1929 ?', '1929?'],
    ['[ca. 1929?]', '1929%'],
    ['2/22/1912', '1912-02-22'],
    ['2/1912', '1912-02'],
    ['1912-2-5', '1912-02-05'],
    ['Feb. 22, 1912', '1912-02-22'],
    ['22 February 1912', '1912-02-22'],
    ['February 1912', '1912-02'],
    ['1920s', '192X'],
    ["1920's", '192X'],
    ['1920-1929', '1920/1929'],
    ['1920 to 1929', '1920/1929'],
  ])('suggests %s → %s', (value, suggestion) => {
    expect(edtfSuggestion(value)).toBe(suggestion);
    expect(isEdtf(suggestion)).toBe(true);
  });

  it.each(['1898', 'sometime', '13/45/1912', 'Smarch 1912', '1929-1920', ''])(
    'does not guess for %j',
    (value) => {
      expect(edtfSuggestion(value)).toBeUndefined();
    },
  );
});

describe('language codes', () => {
  it.each([
    ['English', 'eng'],
    ['en', 'eng'],
    ['fra', 'fre'],
    ['ENG', 'eng'],
    ['http://id.loc.gov/vocabulary/iso639-2/spa', 'spa'],
  ])('suggests %s → %s', (value, code) => {
    expect(languageCodeFor(value)).toBe(code);
  });

  it('says nothing for a code already right or a name it does not know', () => {
    expect(languageCodeFor('eng')).toBeUndefined();
    expect(languageCodeFor('Klingon')).toBeUndefined();
  });
});

describe('rights URI suggestions', () => {
  it.each([
    [
      'https://rightsstatements.org/vocab/NoC-US/1.0/',
      'http://rightsstatements.org/vocab/NoC-US/1.0/',
    ],
    [
      'http://rightsstatements.org/page/InC/1.0/?language=en',
      'http://rightsstatements.org/vocab/InC/1.0/',
    ],
    [
      'http://www.rightsstatements.org/vocab/NoC-US/1.0',
      'http://rightsstatements.org/vocab/NoC-US/1.0/',
    ],
    ['noc-us', 'http://rightsstatements.org/vocab/NoC-US/1.0/'],
    [
      'https://creativecommons.org/licenses/by/4.0/legalcode',
      'https://creativecommons.org/licenses/by/4.0/',
    ],
  ])('suggests %s → %s', (value, uri) => {
    expect(rightsUriSuggestion(value)).toBe(uri);
  });

  it('says nothing for an accepted URI or an unknown statement', () => {
    expect(rightsUriSuggestion('http://rightsstatements.org/vocab/NoC-US/1.0/')).toBeUndefined();
    expect(rightsUriSuggestion('http://rightsstatements.org/vocab/Nope/1.0/')).toBeUndefined();
    expect(rightsUriSuggestion('public domain')).toBeUndefined();
  });
});

describe('vocabulary suggestions', () => {
  it('finds the value differing only in case, spacing or punctuation', () => {
    expect(vocabularySuggestion(TITLE_TYPES, 'Alternative')).toBe('alternative');
    expect(vocabularySuggestion(['still image', 'text'], 'Still-Image')).toBe('still image');
    expect(vocabularySuggestion(TITLE_TYPES, 'alternative')).toBeUndefined();
    expect(vocabularySuggestion(TITLE_TYPES, 'other')).toBeUndefined();
  });
});

describe('column suggestions', () => {
  const known = ['work_accession_number', 'filename', ...PROFILE_COLUMNS.map((c) => c.header)];

  it.each([
    ['titleinfo.title', ['titleInfo.title']],
    ['Work Accession Number', ['work_accession_number']],
    ['Title', ['titleInfo.title', 'relatedItem.title']],
    ['Subject', ['subject.value']],
    ['langauge', ['language']],
    ['colour', []],
    // Too many columns end in "type" to pick one.
    ['Type', []],
  ])('suggests for %s', (header, suggestions) => {
    expect(columnSuggestions(header, known)).toStrictEqual(suggestions);
  });

  it('quotes choices for a message', () => {
    expect(quotedChoices(['a'])).toBe('"a"');
    expect(quotedChoices(['a', 'b'])).toBe('"a" or "b"');
    expect(quotedChoices(['a', 'b', 'c'])).toBe('"a", "b" or "c"');
  });
});
