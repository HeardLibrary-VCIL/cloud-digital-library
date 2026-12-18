import { describe, expect, it } from 'vitest';
import { iiifUrls } from '../src/api/iiif.js';
import { searchQuery } from '../src/api/queries.js';
import { decadeLabel, readableEdtf, yearsLabel } from '../src/lib/dates.js';
import { languageName } from '../src/lib/languages.js';
import type { WorkHit } from '../src/api/client.js';
import { workFacts } from '../src/components/WorkCard.js';
import { CONFIG, FIXTURES } from './fake-api.js';

describe('dates', () => {
  it.each([
    ['1938', '1938'],
    ['1938~', 'about 1938'],
    ['1938?', '1938?'],
    ['1938%', 'about 1938?'],
    ['1898/1905', '1898–1905'],
    ['1898~/1905', 'about 1898–1905'],
    ['../1900', 'before 1900'],
    ['1900/..', 'after 1900'],
    ['189X', '1890s'],
    ['19XX', '1900s'],
    ['1900-05', 'May 1900'],
    ['1900-05-02', 'May 2, 1900'],
    ['spring 1900', 'spring 1900'],
  ])('reads EDTF %s as %s', (edtf, text) => {
    expect(readableEdtf(edtf)).toBe(text);
  });

  it('labels hit years and decade facets', () => {
    expect(yearsLabel(1898, 1898)).toBe('1898');
    expect(yearsLabel(1898, 1905)).toBe('1898–1905');
    expect(yearsLabel(null, 1905)).toBe('1905');
    expect(yearsLabel(null, null)).toBeUndefined();
    expect(decadeLabel('1890-1899')).toBe('1890s');
    expect(decadeLabel('1890-1910')).toBe('1890–1910');
    // The BCE decades and ranges the Met's works brought to demo.
    expect(decadeLabel('-3650--3641')).toBe('3650–3641 BCE');
    expect(decadeLabel('-10--1')).toBe('10–1 BCE');
    expect(decadeLabel('0-9')).toBe('0s');
    expect(decadeLabel('-20-1900')).toBe('20 BCE–1900');
    expect(decadeLabel('-3500')).toBe('3500 BCE');
    expect(decadeLabel('1898')).toBe('1898');
  });
});

describe('languageName', () => {
  it('names ISO 639-2 codes, bibliographic ones included', () => {
    expect(languageName('eng')).toBe('English');
    expect(languageName('fre')).toBe('French');
    expect(languageName('ger')).toBe('German');
    expect(languageName('zzz')).toBe('zzz');
  });
});

describe('searchQuery', () => {
  it('sends only what is set, facets as repeated f.* parameters', () => {
    expect(searchQuery({})).toEqual({});
    expect(
      searchQuery({
        q: '  oz ',
        filters: { subject: ['Cyclones', 'Kansas'], genre: [], year: '1900-1909' },
        sort: 'title',
        limit: 24,
      }),
    ).toEqual({
      q: 'oz',
      'f.subject': ['Cyclones', 'Kansas'],
      'f.year': '1900-1909',
      sort: 'title',
      limit: 24,
    });
    expect(searchQuery({ q: '   ' })).toEqual({});
  });
});

describe('iiifUrls', () => {
  it('builds image, info.json, manifest and collection URLs from config.json', () => {
    const urls = iiifUrls(CONFIG);
    expect(urls.image('fs-1', 400)).toBe(
      'https://api.example.org/iiif/3/fs-1/full/!400,400/0/default.jpg',
    );
    expect(urls.info('fs-1')).toBe('https://api.example.org/iiif/3/fs-1/info.json');
    expect(urls.manifest('w-1')).toBe('https://api.example.org/api/v1/iiif/manifests/w-1');
    expect(urls.collection('c-1')).toBe('https://api.example.org/api/v1/iiif/collections/c-1');
  });
});

describe('workFacts (B1 fields are optional)', () => {
  const hit = FIXTURES.search.items[0] as WorkHit;
  it('shows years and the collection when the API sends no genres', () => {
    expect(hit.genres).toBeUndefined();
    expect(workFacts(hit)).toBe(`${String(hit.yearStart)} · ${hit.collections[0]?.title ?? ''}`);
  });
  it('shows the first genre once the API sends genres', () => {
    expect(workFacts({ ...hit, genres: ['Photochroms', 'Landscapes'] })).toBe(
      `${String(hit.yearStart)} · Photochroms`,
    );
  });
});
