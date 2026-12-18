import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SiteFile } from '../src/config/site.js';
import { holdingsLine } from '../src/pages/home/Hero.js';
import { collectionsWithThumbnails } from './collection-api.js';
import { FakePublicApi, FIXTURES, json } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

const SITE: SiteFile = {
  hero: {
    workId: FIXTURES.workImage.id,
    eyebrow: 'Photographs · Posters · Rare books',
    title: 'Explore our digital collections',
    caption: 'Yellowstone, 1938',
  },
  searchSuggestions: ['Mountains', 'Wizard of Oz'],
  about: {
    title: 'Open collections, built to be reused',
    body: ['Every image is served over IIIF.', 'A second paragraph.'],
    fileSetId: FIXTURES.workBook.representativeFileSetId,
  },
};

async function settled(queryClient: { isFetching: () => number }) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

describe('the home page', () => {
  it('has the hero from site.json: eyebrow, title, holdings, search and suggestions', async () => {
    const { queryClient, router } = renderSite('/', { site: SITE });
    const hero = screen
      .getByRole('heading', { level: 1, name: 'Explore our digital collections' })
      .closest('section');
    if (hero === null) throw new Error('no hero');
    expect(within(hero).getByText('Photographs · Posters · Rare books')).toBeVisible();
    expect(
      await within(hero).findByText(
        '20 works from three collections, free to view, zoom, download and reuse.',
      ),
    ).toBeVisible();
    const suggestions = within(hero).getByRole('navigation', { name: 'Suggested searches' });
    expect(within(suggestions).getByRole('link', { name: 'Mountains' })).toHaveAttribute(
      'href',
      '/search?q=Mountains',
    );
    expect(within(suggestions).getByRole('link', { name: 'Wizard of Oz' })).toHaveAttribute(
      'href',
      '/search?q=Wizard+of+Oz',
    );
    expect(within(hero).getByRole('link', { name: 'Yellowstone, 1938' })).toHaveAttribute(
      'href',
      `/works/${FIXTURES.workImage.id}`,
    );
    await settled(queryClient);
    // The hero image is the hero work's representative image.
    const image = hero.querySelector('img');
    expect(image?.getAttribute('src')).toContain(
      `/${FIXTURES.workImage.representativeFileSetId}/full/`,
    );
    expect(router.state.location.pathname).toBe('/');
    expect(await axeViolations()).toEqual([]);
  });

  it('names the library in the hero without a site.json', () => {
    renderSite('/');
    expect(screen.getByRole('heading', { level: 1, name: 'Cloud Digital Library' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Suggested searches' })).toBeNull();
  });

  it('features the API’s featured collections first, then the others', async () => {
    renderSite('/');
    const section = (await screen.findByRole('heading', { name: 'Featured collections' })).closest(
      'section',
    );
    if (section === null) throw new Error('no featured section');
    const titles = (await within(section).findAllByRole('heading', { level: 3 })).map(
      (heading) => heading.textContent,
    );
    expect(titles[0]).toBe('Colorado in Photochrom, 1898-1905');
    expect(titles).toHaveLength(3);
    expect(within(section).getByRole('link', { name: /Colorado in Photochrom/ })).toHaveAttribute(
      'href',
      '/collections/colorado-photochroms',
    );
    expect(within(section).getByText('Featured')).toBeVisible();
    expect(within(section).getByRole('link', { name: /All collections/ })).toHaveAttribute(
      'href',
      '/collections',
    );
  });

  it('features site.json’s collections in its order', async () => {
    renderSite('/', {
      site: { featuredCollections: ['wpa-national-park-posters', 'childrens-books', 'gone'] },
    });
    const section = (await screen.findByRole('heading', { name: 'Featured collections' })).closest(
      'section',
    );
    if (section === null) throw new Error('no featured section');
    const titles = (await within(section).findAllByRole('heading', { level: 3 })).map(
      (heading) => heading.textContent,
    );
    expect(titles).toEqual(['National Park Posters of the WPA Era', "Children's Books, 1900-1924"]);
  });

  it('shows card images from the representative works, one request each', async () => {
    const { api, queryClient } = renderSite('/');
    await settled(queryClient);
    const works = api.requests.filter((url) => url.pathname.includes('/works/'));
    expect(works.map((url) => url.pathname.split('/').at(-1)).sort()).toEqual(
      FIXTURES.collections.items.map((item) => item.representativeWorkId).sort(),
    );
  });

  // Live on demo after the Met load test, the facet listed 411 decades (3650 BCE to the 2020s)
  // and the chart drew a bar for each, 23,589 px wide: the page scrolled far to the right.
  it('charts only the busiest decades of hundreds, in order, and links to all of them', async () => {
    // 3650 BCE to the 2020s, 411 decades with works, the busiest in the 1800s.
    const busy: Record<number, number> = { [-3650]: 40, 1850: 90, 1860: 300, 1890: 120 };
    const starts = [
      ...Array.from({ length: 240 }, (_, index) => -3650 + index * 10),
      ...Array.from({ length: 171 }, (_, index) => 320 + index * 10),
    ];
    const decades = starts.map((start) => ({
      value: `${String(start)}-${String(start + 9)}`,
      label: `${String(start)}s`,
      count: busy[start] ?? (start >= 1500 ? 20 + Math.abs(start % 7) : 1),
    }));
    const api = new FakePublicApi().on('/search', () =>
      json({ ...FIXTURES.search, facets: { ...FIXTURES.search.facets, year: decades } }),
    );
    renderSite('/', { api });
    const section = (await screen.findByRole('heading', { name: 'Browse by decade' })).closest(
      'section',
    );
    if (section === null) throw new Error('no decades');
    expect(within(section).getByRole('link', { name: 'All 411 decades' })).toHaveAttribute(
      'href',
      '/search',
    );
    const bars = within(section).getByRole('list');
    const links = within(bars).getAllByRole('link');
    expect(links).toHaveLength(8);
    expect(links[0]).toHaveAccessibleName('3650–3641 BCE 40 works');
    expect(links[0]).toHaveAttribute('href', '/search?f.year=-3650--3641');
    const shown = links.map((link) =>
      new URLSearchParams(link.getAttribute('href')?.split('?')[1]).get('f.year'),
    );
    expect(shown).toEqual(
      expect.arrayContaining(['-3650--3641', '1850-1859', '1860-1869', '1890-1899']),
    );
    const order = decades.map((decade) => decade.value);
    expect(shown.map((value) => order.indexOf(value ?? ''))).toEqual(
      shown.map((value) => order.indexOf(value ?? '')).sort((x, y) => x - y),
    );
    // The two least of the eight give way on a phone.
    expect(
      within(bars)
        .getAllByRole('listitem')
        .filter((item) => item.className.includes('max-sm:hidden')),
    ).toHaveLength(2);
    expect(bars.closest('section')).toHaveClass('min-w-0');
  });

  it('browses by decade and popular subjects from the facets of an empty search', async () => {
    const { api } = renderSite('/');
    const decades = (await screen.findByRole('heading', { name: 'Browse by decade' })).closest(
      'section',
    );
    if (decades === null) throw new Error('no decades');
    expect(within(decades).getByRole('link', { name: '1890s 8 works' })).toHaveAttribute(
      'href',
      '/search?f.year=1890-1899',
    );
    expect(within(decades).getAllByRole('link')).toHaveLength(FIXTURES.search.facets.year.length);
    const subjects = screen.getByRole('heading', { name: 'Popular subjects' }).closest('section');
    if (subjects === null) throw new Error('no subjects');
    const first = FIXTURES.search.facets.subject[0];
    const genre = FIXTURES.search.facets.genre[0];
    if (first === undefined || genre === undefined) throw new Error('no facets');
    expect(
      within(subjects).getByRole('link', { name: `${first.label} ${String(first.count)}` }),
    ).toHaveAttribute(
      'href',
      `/search?${new URLSearchParams({ 'f.subject': first.value }).toString()}`,
    );
    expect(
      within(subjects).getByRole('link', { name: `${genre.label} ${String(genre.count)}` }),
    ).toHaveAttribute(
      'href',
      `/search?${new URLSearchParams({ 'f.genre': genre.value }).toString()}`,
    );
    const browse = api.calls('/search').find((url) => url.searchParams.get('limit') === '1');
    expect(browse?.searchParams.get('q')).toBeNull();
  });

  it('leaves "Recently added" out, unasked, on an API without B1', async () => {
    const { api, queryClient } = renderSite('/');
    await settled(queryClient);
    expect(screen.queryByRole('heading', { name: 'Recently added' })).toBeNull();
    expect(api.calls('/search').some((url) => url.searchParams.get('sort') === 'recent')).toBe(
      false,
    );
  });

  it('shows "Recently added" on an API with B1', async () => {
    const api = new FakePublicApi()
      .on('/collections', () => json(collectionsWithThumbnails()))
      .on('/search', (url) =>
        json(
          url.searchParams.get('sort') === 'recent'
            ? { ...FIXTURES.search, sort: 'recent', items: FIXTURES.search.items.slice(0, 6) }
            : FIXTURES.search,
        ),
      );
    const { queryClient } = renderSite('/', { api });
    const section = (await screen.findByRole('heading', { name: 'Recently added' })).closest(
      'section',
    );
    if (section === null) throw new Error('no recent section');
    expect(within(section).getAllByRole('listitem')).toHaveLength(6);
    expect(within(section).getByRole('link', { name: /See all/ })).toHaveAttribute(
      'href',
      '/search?sort=recent',
    );
    // With B1 the cards take the API's thumbnails: no request per card.
    await settled(queryClient);
    expect(api.requests.some((url) => url.pathname.includes('/works/'))).toBe(false);
    expect(await axeViolations()).toEqual([]);
  });

  it('has the about card from site.json', () => {
    renderSite('/', { site: SITE });
    const card = screen
      .getByRole('heading', { level: 2, name: 'Open collections, built to be reused' })
      .closest('section');
    if (card === null) throw new Error('no about card');
    expect(within(card).getByText('Every image is served over IIIF.')).toBeVisible();
    expect(within(card).queryByText('A second paragraph.')).toBeNull();
    expect(within(card).getByRole('link', { name: 'Read more' })).toHaveAttribute('href', '/about');
    expect(within(card).getByRole('link', { name: 'For developers' })).toHaveAttribute(
      'href',
      '/about#developers',
    );
  });
});

describe('holdingsLine', () => {
  it('counts works and collections in words a reader expects', () => {
    expect(holdingsLine(20, 3)).toBe(
      '20 works from three collections, free to view, zoom, download and reuse.',
    );
    expect(holdingsLine(1, 1)).toBe(
      '1 work from one collection, free to view, zoom, download and reuse.',
    );
    expect(holdingsLine(1200, 14)).toBe(
      '1,200 works from 14 collections, free to view, zoom, download and reuse.',
    );
    expect(holdingsLine(5, 0)).toBe('5 works, free to view, zoom, download and reuse.');
  });
});
