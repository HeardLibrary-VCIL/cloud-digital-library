import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakePublicApi, FIXTURES, json, problem, resuming } from './fake-api.js';
import searchColorado from './fixtures/search-colorado.json' with { type: 'json' };
import { axeViolations, renderSite } from './render.js';

/**
 * The search screen (slice P1) on answers recorded from Cdl-demo: keywords, facets, chips,
 * sort, grid and list, "Show more", the filter sheet and its state in the URL.
 */

const PHOTOCHROMS = FIXTURES.collections.items.find((c) => c.slug === 'colorado-photochroms');
if (PHOTOCHROMS === undefined) throw new Error('fixtures: no photochrom collection');
const COLORADO_PATH = `/search?q=colorado&f.collection=${PHOTOCHROMS.id}&f.year=1890-1899`;

type Hit = (typeof FIXTURES.search.items)[number];

/** The browse answer's hits with the optional API additions (B1) filled in. */
function withAdditions(hit: Hit, index: number) {
  return {
    ...hit,
    creators: index === 0 ? ['Detroit Photographic Co.'] : [],
    genres: ['Photochrom prints'],
    snippet:
      index === 0
        ? { text: 'A view of Boulder below the Flatirons.', highlights: [{ start: 10, end: 17 }] }
        : null,
  };
}

/**
 * A `/search` that pages over `items` by `limit` and an offset cursor, with the browse answer's
 * facets: enough to exercise "Show more".
 */
function pagingApi(items: readonly unknown[]) {
  return new FakePublicApi().on('/search', (url) => {
    const limit = Number(url.searchParams.get('limit') ?? '20');
    const from = Number(url.searchParams.get('cursor') ?? '0');
    const next = from + limit;
    return json({
      ...FIXTURES.search,
      total: items.length,
      items: items.slice(from, next),
      nextCursor: next < items.length ? String(next) : null,
    });
  });
}

/** Thirty hits: the twenty browse hits and ten more with new ids. */
const THIRTY = [
  ...FIXTURES.search.items,
  ...FIXTURES.search.items.slice(0, 10).map((hit, index) => ({
    ...hit,
    id: hit.id.replace(/.{4}$/, `ff${String(index).padStart(2, '0')}`),
    title: `${hit.title} (copy)`,
  })),
];

async function settled(queryClient: { isFetching: () => number }) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

const lastSearch = (api: FakePublicApi) => api.calls('/search').at(-1)?.searchParams;
const filters = () => screen.getByRole('complementary', { name: 'Filters' });

describe('search', () => {
  it('browses every work by title, with the facets in the panel', async () => {
    const { queryClient } = renderSite('/search');
    expect(await screen.findByRole('heading', { level: 1, name: 'All works' })).toBeVisible();
    await settled(queryClient);
    expect(
      screen.getByText('20 works · browse everything, or narrow with the filters'),
    ).toBeVisible();
    expect(screen.getAllByRole('link', { name: /Colorado/ }).length).toBeGreaterThan(5);
    const panel = filters();
    for (const group of ['Collection', 'Date', 'Subject', 'Name', 'Language']) {
      expect(within(panel).getByRole('button', { name: group })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
    }
    // Genre is folded until opened (S3).
    expect(within(panel).getByRole('button', { name: 'Genre' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // Language codes are named until the API labels them.
    expect(within(panel).getByRole('checkbox', { name: 'English (2 works)' })).toBeVisible();
    expect(within(panel).getByRole('checkbox', { name: '1890s (8 works)' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveDisplayValue('Title A–Z');
    expect(screen.getByRole('button', { name: 'Grid' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Showing all 20 results')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });

  it('shows a filtered search: counts, checked values and removable chips', async () => {
    const api = new FakePublicApi().on('/search', () => json(searchColorado));
    const { queryClient } = renderSite(COLORADO_PATH, { api });
    expect(
      await screen.findByRole('heading', { level: 1, name: '8 results for “colorado”' }),
    ).toBeVisible();
    await settled(queryClient);
    const sent = lastSearch(api);
    expect(sent?.get('q')).toBe('colorado');
    expect(sent?.getAll('f.collection')).toEqual([PHOTOCHROMS.id]);
    expect(sent?.get('f.year')).toBe('1890-1899');
    expect(
      within(filters()).getByRole('checkbox', {
        name: 'Colorado in Photochrom, 1898-1905 (8 works)',
      }),
    ).toBeChecked();
    expect(within(filters()).getByRole('checkbox', { name: '1890s (8 works)' })).toBeChecked();
    expect(within(filters()).getByRole('checkbox', { name: '1900s (6 works)' })).not.toBeChecked();
    const chips = screen.getByRole('list', { name: 'Active filters' });
    expect(
      within(chips)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual([
      'Remove filter Collection: Colorado in Photochrom, 1898-1905',
      'Remove filter Date: 1890s',
    ]);
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveDisplayValue('Relevance');
    expect(screen.getByRole('button', { name: 'Filters · 2' })).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });

  // Live on demo, /search?f.year=-3650--3641 (a BCE decade from the home page) showed every
  // work with no decade checked: the URL's negative years were dropped as malformed.
  it('filters by a BCE decade from the URL, and swaps and removes it', async () => {
    const user = userEvent.setup();
    const year = [
      { value: '-3650--3641', label: '3650–3641 BCE', count: 3 },
      { value: '-3500--3491', label: '3500–3491 BCE', count: 2 },
      { value: '1890-1899', label: '1890s', count: 8 },
    ];
    const api = new FakePublicApi().on('/search', () =>
      json({ ...searchColorado, facets: { ...searchColorado.facets, year } }),
    );
    const { router, queryClient } = renderSite('/search?f.year=-3650--3641', { api });
    await settled(queryClient);
    expect(lastSearch(api)?.get('f.year')).toBe('-3650--3641');
    expect(
      await within(filters()).findByRole('checkbox', { name: '3650–3641 BCE (3 works)' }),
    ).toBeChecked();
    expect(screen.getByRole('button', { name: 'Remove filter Date: 3650–3641 BCE' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Filters · 1' })).toBeVisible();

    await user.click(within(filters()).getByRole('checkbox', { name: '3500–3491 BCE (2 works)' }));
    expect(router.state.location.search).toBe('?f.year=-3500--3491');
    await waitFor(() => {
      expect(lastSearch(api)?.get('f.year')).toBe('-3500--3491');
    });
    await user.click(screen.getByRole('button', { name: 'Remove filter Date: 3500–3491 BCE' }));
    expect(router.state.location.search).toBe('');
  });

  it('turns facets on and off through the URL, one history entry each', async () => {
    const user = userEvent.setup();
    const { router, api, queryClient } = renderSite('/search');
    await screen.findByRole('heading', { level: 1, name: 'All works' });
    await settled(queryClient);

    await user.click(within(filters()).getByRole('checkbox', { name: 'Mountains (8 works)' }));
    expect(router.state.location.search).toBe('?f.subject=Mountains');
    await waitFor(() => {
      expect(lastSearch(api)?.getAll('f.subject')).toEqual(['Mountains']);
    });
    await user.click(within(filters()).getByRole('checkbox', { name: 'Waterfalls (3 works)' }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
      'Mountains',
      'Waterfalls',
    ]);

    // The decade is one range: checking another swaps it.
    await user.click(within(filters()).getByRole('checkbox', { name: '1890s (8 works)' }));
    await user.click(within(filters()).getByRole('checkbox', { name: '1900s (11 works)' }));
    expect(new URLSearchParams(router.state.location.search).get('f.year')).toBe('1900-1909');

    await user.click(screen.getByRole('button', { name: 'Remove filter Subject: Mountains' }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
      'Waterfalls',
    ]);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(router.state.location.search).toBe('');
    expect(screen.queryByRole('list', { name: 'Active filters' })).toBeNull();

    // Back walks the filters back.
    await router.navigate(-1);
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
        'Waterfalls',
      ]);
    });
    await waitFor(() => {
      expect(
        within(filters()).getByRole('checkbox', { name: 'Waterfalls (3 works)' }),
      ).toBeChecked();
    });
  });

  it('shows more values of a long facet', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderSite('/search');
    await settled(queryClient);
    const panel = filters();
    expect(within(panel).queryByRole('checkbox', { name: /^Geysers/ })).toBeNull();
    const more = within(panel).getByRole('button', { name: /Show \d+ more subject filters/ });
    await user.click(more);
    expect(within(panel).getByRole('checkbox', { name: 'Geysers (1 work)' })).toBeVisible();
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(more).toHaveAccessibleName('Show fewer subject filters');
  });

  it('sorts, offering relevance with keywords and the date sorts only on an API with them', async () => {
    const user = userEvent.setup();
    const { router, api, queryClient } = renderSite('/search?q=oz');
    expect(
      await screen.findByRole('heading', { level: 1, name: /results? for “oz”/ }),
    ).toBeVisible();
    await settled(queryClient);
    const sort = screen.getByRole('combobox', { name: 'Sort' });
    expect(within(sort).getByRole('option', { name: 'Relevance' })).toBeEnabled();
    expect(within(sort).queryByRole('option', { name: 'Date, oldest first' })).toBeNull();
    await user.selectOptions(sort, 'Title A–Z');
    expect(new URLSearchParams(router.state.location.search).get('sort')).toBe('title');
    await waitFor(() => {
      expect(lastSearch(api)?.get('sort')).toBe('title');
    });
  });

  it('offers the date sorts when the hits carry the API additions', async () => {
    const user = userEvent.setup();
    const api = new FakePublicApi().on('/search', () =>
      json({ ...FIXTURES.search, items: FIXTURES.search.items.map(withAdditions) }),
    );
    const { router, queryClient } = renderSite('/search', { api });
    await settled(queryClient);
    const sort = screen.getByRole('combobox', { name: 'Sort' });
    // Relevance needs keywords.
    expect(within(sort).getByRole('option', { name: 'Relevance (with a search)' })).toBeDisabled();
    await user.selectOptions(sort, 'Recently added');
    expect(new URLSearchParams(router.state.location.search).get('sort')).toBe('recent');
  });

  it('drops a date sort an older API refuses', async () => {
    const api = new FakePublicApi().on('/search', (url) =>
      url.searchParams.get('sort') === 'date'
        ? problem(400, 'validation', 'The request failed validation')
        : json(FIXTURES.search),
    );
    const { router } = renderSite('/search?sort=date', { api });
    await waitFor(() => {
      expect(router.state.location.search).toBe('');
    });
    expect(await screen.findByText('Showing all 20 results')).toBeVisible();
  });

  it('lists results as rows, with creators and the matched words when the API sends them', async () => {
    const user = userEvent.setup();
    const api = new FakePublicApi().on('/search', () =>
      json({ ...FIXTURES.search, items: FIXTURES.search.items.map(withAdditions) }),
    );
    const { router, queryClient } = renderSite('/search', { api });
    await settled(queryClient);
    await user.click(screen.getByRole('button', { name: 'List' }));
    expect(router.state.location.search).toBe('?view=list');
    expect(screen.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    const first = screen.getByRole('link', { name: /Boulder, Colorado/ });
    expect(first).toHaveTextContent('Detroit Photographic Co.');
    expect(first).toHaveTextContent('1900 · Photochrom prints · Colorado in Photochrom');
    expect(first).toHaveTextContent('PHC-0001');
    expect(first.querySelector('mark')).toHaveTextContent('Boulder');
    expect(await axeViolations()).toEqual([]);
  });

  it('lists rows without the additions on an older API', async () => {
    const { queryClient } = renderSite('/search?view=list');
    await settled(queryClient);
    const first = screen.getByRole('link', { name: /Boulder, Colorado/ });
    expect(first).toHaveTextContent('1900 · Colorado in Photochrom, 1898-1905');
    expect(first.querySelector('mark')).toBeNull();
  });

  it('shows more results a page at a time and moves focus to the first new one', async () => {
    const user = userEvent.setup();
    const api = pagingApi(THIRTY);
    const { queryClient } = renderSite('/search', { api });
    await settled(queryClient);
    const results = () =>
      within(screen.getByRole('region', { name: 'All works' })).getAllByRole('listitem');
    expect(results()).toHaveLength(24);
    expect(screen.getByText('Showing 24 of 30')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show 6 more' }));
    await waitFor(() => {
      expect(results()).toHaveLength(30);
    });
    expect(screen.getByText('Showing all 30 results')).toBeVisible();
    const next = api.calls('/search').at(-1)?.searchParams;
    expect(next?.get('cursor')).toBe('24');
    // Later pages ask for no facet counts.
    expect(next?.get('facets')).toBe('false');
    await waitFor(() => {
      expect(results()[24]?.querySelector('a')).toHaveFocus();
    });
  });

  it('filters in a sheet below the lg breakpoint', async () => {
    const user = userEvent.setup();
    const api = new FakePublicApi().on('/search', () => json(searchColorado));
    const { router, queryClient } = renderSite(COLORADO_PATH, { api });
    await settled(queryClient);
    await user.click(screen.getByRole('button', { name: 'Filters · 2' }));
    const sheet = await screen.findByRole('dialog', { name: 'Filters' });
    expect(within(sheet).getByRole('checkbox', { name: '1890s (8 works)' })).toBeChecked();
    expect(await axeViolations(sheet)).toEqual([]);
    await user.click(within(sheet).getByRole('checkbox', { name: 'Mountains (4 works)' }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
      'Mountains',
    ]);
    await user.click(within(sheet).getByRole('button', { name: 'Show 8 results' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    });
  });

  it('searches on Enter, keeping the filters, and only suggests while typing', async () => {
    const user = userEvent.setup();
    const { router, api, queryClient } = renderSite('/search?f.subject=Mountains');
    await settled(queryClient);
    const box = within(screen.getByRole('search', { name: 'Site' })).getByRole('combobox');
    const searches = api.calls('/search').length;
    await user.type(box, 'oz');
    // Typing pauses: the box asks for suggestions, never for results (whole words, S4).
    await waitFor(() => {
      expect(api.calls('/suggest').map((url) => url.searchParams.get('q'))).toEqual(['oz']);
    });
    expect(api.calls('/search')).toHaveLength(searches);
    expect(router.state.location.search).toBe('?f.subject=Mountains');
    await user.type(box, '{Enter}');
    expect(router.state.location.search).toBe('?f.subject=Mountains&q=oz');
    expect(router.state.historyAction).toBe('PUSH');
    await waitFor(() => {
      expect(lastSearch(api)?.get('q')).toBe('oz');
    });
    // The search counts its facets with its results, in one request.
    expect(lastSearch(api)?.has('facets')).toBe(false);
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/for “oz”/);
    });
    expect(
      await within(filters()).findByRole('checkbox', { name: /^Wizards--Juvenile fiction/ }),
    ).toBeVisible();
  });

  it('says so when nothing matches, with a way out', async () => {
    const { queryClient } = renderSite('/search?q=zzzz');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'No results for “zzzz”' }),
    ).toBeVisible();
    await settled(queryClient);
    expect(screen.getByText('Try a different search')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Browse all works' })).toHaveAttribute(
      'href',
      '/search',
    );
    expect(await axeViolations()).toEqual([]);
  });

  it('heads the results with the query as the API read it, its quotes never doubled', async () => {
    const answer = (query: string) =>
      new FakePublicApi().on('/search', () => json({ ...FIXTURES.search, query, total: 12 }));
    const first = renderSite(`/search?q=${encodeURIComponent('“Pike’s Peak” - “Wilson Peak”')}`, {
      api: answer('"Pike\'s Peak" NOT "Wilson Peak"'),
    });
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: "12 results for “Pike's Peak” NOT “Wilson Peak”",
      }),
    ).toBeVisible();
    first.unmount();
    renderSite('/search?q=%22Pikes%20Peak%22', { api: answer('"Pikes Peak"') });
    expect(
      await screen.findByRole('heading', { level: 1, name: '12 results for “Pikes Peak”' }),
    ).toBeVisible();
  });

  it('offers to clear filters that match nothing', async () => {
    const user = userEvent.setup();
    const { router, queryClient } = renderSite('/search?q=zzzz&f.subject=Mountains');
    await settled(queryClient);
    expect(screen.getByText('Nothing matches all these filters')).toBeVisible();
    // The selected value stays listed, so it can be turned off.
    expect(within(filters()).getByRole('checkbox', { name: 'Mountains (0 works)' })).toBeChecked();
    const clear = screen.getAllByRole('button', { name: 'Clear filters' }).at(-1);
    if (clear === undefined) throw new Error('no "Clear filters"');
    await user.click(clear);
    expect(router.state.location.search).toBe('?q=zzzz');
  });

  it('waits for the database to wake up', async () => {
    const api = new FakePublicApi().on('/search', () => resuming());
    renderSite('/search?q=oz', { api });
    expect(
      await screen.findByRole('heading', { level: 2, name: 'The library is waking up' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Results for “oz”' })).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });
});

describe('search with the keyword band first (S2 of the search layer)', () => {
  const [first, second, third] = FIXTURES.search.items;
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error('fixtures: three hits needed');
  }
  const match = (keyword: number | null, image: number | null) => ({
    keyword,
    image,
    imageFileSetId: null,
    images: [],
    imageCount: image === null ? 0 : 1,
    transcript: null,
    moments: [],
    momentCount: 0,
  });
  const bandsApi = (keywordHits: number) =>
    new FakePublicApi().on('/search', () =>
      json({
        ...FIXTURES.search,
        query: 'Pikes Peak',
        sort: 'relevance',
        total: keywordHits,
        similarTotal: 2,
        items: [
          ...(keywordHits > 0 ? [{ ...first, band: 'keyword', match: match(1, null) }] : []),
          { ...second, band: 'similar', match: match(null, 1) },
          { ...third, band: 'similar', match: match(null, 2) },
        ],
        nextCursor: null,
        contentSearch: 'on',
      }),
    );

  it('counts the keyword matches and labels the pictures after them', async () => {
    const { queryClient } = renderSite('/search?q=Pikes%20Peak', { api: bandsApi(1) });
    await settled(queryClient);
    expect(
      screen.getByRole('heading', { level: 1, name: '1 result for “Pikes Peak”' }),
    ).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sorted by relevance · matched in records and transcripts · facet counts cover these matches',
    );
    const band = screen.getByRole('region', { name: 'Looks like “Pikes Peak”' });
    expect(band).toHaveTextContent(
      '2 works found by what their pictures show, not by their records; not counted above.',
    );
    expect(within(band).getAllByRole('link')).toHaveLength(2);
    expect(screen.getByText('Showing all 1 result and 2 works like it')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });

  it('says no record mentions it when only pictures matched', async () => {
    const { queryClient } = renderSite('/search?q=Pikes%20Peak&view=list', { api: bandsApi(0) });
    await settled(queryClient);
    expect(
      screen.getByRole('heading', { level: 1, name: 'No records mention “Pikes Peak”' }),
    ).toBeVisible();
    expect(screen.getByRole('region', { name: 'Looks like “Pikes Peak”' })).toHaveTextContent(
      '2 works found by what their pictures show, not by their records.',
    );
    expect(screen.queryByText('Try a different search')).toBeNull();
    expect(await axeViolations()).toEqual([]);
  });
});

describe('search with image matches (S14b)', () => {
  const [first, second] = FIXTURES.search.items;
  if (first === undefined || second === undefined) throw new Error('fixtures: two hits needed');
  const MATCHED_IMAGE = '0190a000-0000-7000-8000-00000000beef';
  /** A `q=lion` answer: the first hit found by its picture only, the second by its record. */
  const lionApi = (contentSearch: 'on' | 'unavailable') =>
    new FakePublicApi().on('/search', () =>
      json({
        ...FIXTURES.search,
        sort: 'relevance',
        total: 2,
        items: [
          {
            ...first,
            match:
              contentSearch === 'on'
                ? { keyword: null, image: 1, imageFileSetId: MATCHED_IMAGE }
                : null,
          },
          {
            ...second,
            match:
              contentSearch === 'on' ? { keyword: 1, image: null, imageFileSetId: null } : null,
          },
        ],
        contentSearch,
      }),
    );

  it('shows the matching image, and says when only the picture matched', async () => {
    const { queryClient } = renderSite('/search?q=lion', { api: lionApi('on') });
    await settled(queryClient);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sorted by relevance · matched in records, images and transcripts · facet counts cover every match',
    );
    const cards = within(screen.getByRole('region', { name: /results for “lion”/ })).getAllByRole(
      'link',
    );
    expect(cards[0]).toHaveTextContent('Matched by image');
    expect(cards[0]?.querySelector('img')?.getAttribute('src')).toContain(MATCHED_IMAGE);
    expect(cards[1]).not.toHaveTextContent('Matched by image');
    expect(await axeViolations()).toEqual([]);
  });

  it('marks image matches in the list too', async () => {
    const { queryClient } = renderSite('/search?q=lion&view=list', { api: lionApi('on') });
    await settled(queryClient);
    expect(screen.getAllByText('Matched by image')).toHaveLength(1);
    expect(await axeViolations()).toEqual([]);
  });

  it('lists every matching page of a work, each opening the work at that page', async () => {
    const pages = ['0190a000-0000-7000-8000-00000000be01', '0190a000-0000-7000-8000-00000000be02'];
    const api = new FakePublicApi().on('/search', () =>
      json({
        ...FIXTURES.search,
        sort: 'relevance',
        total: 1,
        items: [
          {
            ...first,
            match: {
              keyword: null,
              image: 1,
              imageFileSetId: pages[0],
              images: [
                { fileSetId: pages[0], similarity: 0.42, page: 5 },
                { fileSetId: pages[1], similarity: 0.31, page: 2 },
              ],
              imageCount: 3,
            },
          },
        ],
        contentSearch: 'on',
      }),
    );
    const { queryClient } = renderSite('/search?q=lion', { api });
    await settled(queryClient);
    const list = screen.getByRole('list', { name: '3 matching pages' });
    const links = within(list).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual(['Page 5', 'Page 2']);
    expect(links[0]).toHaveAttribute('href', `/works/${first.id}?page=5`);
    expect(links[0]?.querySelector('img')?.getAttribute('src')).toContain(pages[0]);
    expect(within(list).getByText('+1')).toBeVisible();
    // The card itself opens the work at its best page.
    expect(screen.getByRole('link', { name: /Matched by image/ })).toHaveAttribute(
      'href',
      `/works/${first.id}?page=5`,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it('says when image matching was unavailable for the search', async () => {
    const { queryClient } = renderSite('/search?q=lion', { api: lionApi('unavailable') });
    await settled(queryClient);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Matching by image and meaning is unavailable right now: these results match by keyword only.',
    );
    expect(screen.queryByText('Matched by image')).toBeNull();
  });
});

describe('search with transcript matches (video demo S3)', () => {
  const [first, second] = FIXTURES.search.items;
  if (first === undefined || second === undefined) throw new Error('fixtures: two hits needed');
  const REEL = '0190a000-0000-7000-8000-00000000a001';
  const REEL_2 = '0190a000-0000-7000-8000-00000000a002';
  const quote = 'we hold that the people are fit to govern themselves…';
  /** A `q=govern themselves` answer: the first hit said it, the second's record has it. */
  const api = () =>
    new FakePublicApi().on('/search', () =>
      json({
        ...FIXTURES.search,
        sort: 'relevance',
        total: 2,
        items: [
          {
            ...first,
            match: {
              keyword: null,
              image: null,
              imageFileSetId: null,
              images: [],
              imageCount: 0,
              transcript: 1,
              moments: [
                {
                  fileSetId: REEL,
                  page: 1,
                  startMs: 15_650,
                  endMs: 74_000,
                  text: quote,
                  highlights: [
                    { start: 35, end: 41 },
                    { start: 42, end: 52 },
                  ],
                  via: ['keyword', 'meaning'],
                },
                {
                  fileSetId: REEL_2,
                  page: 2,
                  startMs: 3_661_000,
                  endMs: 3_720_000,
                  text: 'self-government is the question',
                  highlights: [],
                  via: ['meaning'],
                },
              ],
              momentCount: 5,
            },
          },
          {
            ...second,
            match: {
              keyword: 1,
              image: null,
              imageFileSetId: null,
              images: [],
              imageCount: 0,
              transcript: null,
              moments: [],
              momentCount: 0,
            },
          },
        ],
        contentSearch: 'on',
      }),
    );

  it('quotes what was said with the match marked, and links each moment to the player', async () => {
    const { queryClient } = renderSite('/search?q=govern%20themselves&view=list', { api: api() });
    await settled(queryClient);
    expect(screen.getAllByText('Matched in transcript (machine)')).toHaveLength(1);
    const quoted = screen.getByText(/we hold that the people/, { selector: 'blockquote' });
    expect([...quoted.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual([
      'govern',
      'themselves',
    ]);
    const moments = screen.getByRole('list', { name: '5 matching moments' });
    const chips = within(moments).getAllByRole('link');
    expect(chips.map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'Play from 0:15',
      'Play from 1:01:01, part 2',
    ]);
    expect(chips.map((chip) => chip.textContent)).toEqual(['0:15', '1:01:01']);
    expect(chips[0]).toHaveAttribute('href', `/works/${first.id}?t=15`);
    expect(chips[1]).toHaveAttribute('href', `/works/${first.id}?t=3661&page=2`);
    expect(within(moments).getByText('+3')).toBeVisible();
    // Found by what was said alone: the row itself opens the player at the best moment.
    expect(screen.getByRole('link', { name: new RegExp(first.title) })).toHaveAttribute(
      'href',
      `/works/${first.id}?t=15`,
    );
    expect(screen.getByRole('link', { name: new RegExp(second.title) })).toHaveAttribute(
      'href',
      `/works/${second.id}`,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it('shows the moments under grid cards too', async () => {
    const { queryClient } = renderSite('/search?q=govern%20themselves', { api: api() });
    await settled(queryClient);
    expect(screen.getAllByText('Matched in transcript (machine)')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Play from 0:15' })).toHaveAttribute(
      'href',
      `/works/${first.id}?t=15`,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it('shows nothing of transcripts from an API without them', async () => {
    const older = new FakePublicApi().on('/search', () =>
      json({
        ...FIXTURES.search,
        sort: 'relevance',
        total: 1,
        items: [{ ...first, match: { keyword: 1, image: null, imageFileSetId: null } }],
        contentSearch: 'on',
      }),
    );
    const { queryClient } = renderSite('/search?q=govern', { api: older });
    await settled(queryClient);
    expect(screen.queryByText('Matched in transcript (machine)')).toBeNull();
    expect(screen.queryByRole('link', { name: /Play from/ })).toBeNull();
  });
});
