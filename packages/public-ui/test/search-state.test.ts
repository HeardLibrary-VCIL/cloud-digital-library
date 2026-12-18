import { describe, expect, it } from 'vitest';
import {
  filterCount,
  parseSearch,
  searchHref,
  searchParamsOf,
  toggled,
  type SearchState,
} from '../src/pages/search/state.js';

const ID = '01a12249-8935-7b7b-a3ca-797cf6ed4eeb';
const parse = (query: string) => parseSearch(new URLSearchParams(query));

describe('the search URL', () => {
  it('round-trips every part of the state', () => {
    const state: SearchState = {
      q: 'colorado "pikes peak"',
      filters: {
        collection: [ID],
        subject: ['Mountains', 'Silver mining'],
        name: ['Detroit Photographic Co.'],
        genre: ['Photochrom prints'],
        language: ['eng'],
        year: '1890-1899',
      },
      sort: 'title',
      view: 'list',
    };
    const href = searchHref(state);
    expect(href).toBe(
      `/search?q=colorado+%22pikes+peak%22&f.collection=${ID}&f.subject=Mountains&f.subject=Silver+mining&f.name=Detroit+Photographic+Co.&f.genre=Photochrom+prints&f.language=eng&f.year=1890-1899&sort=title&view=list`,
    );
    expect(parse(href.slice('/search?'.length))).toEqual(state);
  });

  it('round-trips BCE years and ranges, refusing what the API would', () => {
    for (const year of ['-3650--3641', '-3500', '-20-1900', '1898']) {
      const state = { q: '', filters: { year }, view: 'grid' as const };
      expect(searchHref(state)).toBe(`/search?f.year=${year}`);
      expect(parse(`f.year=${year}`)).toEqual(state);
    }
    for (const year of ['--3650', '-3650-', '-', '-36500']) {
      expect(parse(`f.year=${year}`).filters).toEqual({});
    }
  });

  it('leaves out the defaults', () => {
    expect(searchHref({ q: '', filters: {}, view: 'grid' })).toBe('/search');
    expect(searchParamsOf({ q: '', filters: {}, sort: 'relevance', view: 'grid' }).toString()).toBe(
      '',
    );
    expect(
      searchParamsOf({ q: 'oz', filters: {}, sort: 'relevance', view: 'grid' }).toString(),
    ).toBe('q=oz&sort=relevance');
  });

  it('drops what the API would refuse', () => {
    expect(
      parse(
        `q=+oz+&f.collection=photochroms&f.collection=${ID}&f.year=1890s&sort=newest&view=table&f.subject=&f.subject=A&f.subject=A`,
      ),
    ).toEqual({ q: 'oz', filters: { collection: [ID], subject: ['A'] }, view: 'grid' });
    const many = Array.from({ length: 12 }, (_, i) => `f.genre=g${String(i)}`).join('&');
    expect(parse(many).filters.genre).toHaveLength(10);
    expect(parse(`q=${'a'.repeat(600)}`).q).toHaveLength(500);
  });
});

describe('toggling a facet value', () => {
  it('collects term values and swaps the decade', () => {
    let filters = toggled({}, 'subject', 'Mountains', true);
    filters = toggled(filters, 'subject', 'Canyons', true);
    filters = toggled(filters, 'year', '1890-1899', true);
    filters = toggled(filters, 'year', '1900-1909', true);
    expect(filters).toMatchObject({ subject: ['Mountains', 'Canyons'], year: '1900-1909' });
    expect(filterCount(filters)).toBe(3);
    filters = toggled(filters, 'subject', 'Mountains', false);
    filters = toggled(filters, 'year', '1900-1909', false);
    expect(searchParamsOf({ q: '', filters, view: 'grid' }).toString()).toBe('f.subject=Canyons');
    expect(filterCount(toggled(filters, 'subject', 'Canyons', false))).toBe(0);
  });
});
