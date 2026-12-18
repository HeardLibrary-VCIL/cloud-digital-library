import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { filterCollections } from '../src/pages/CollectionsPage.js';
import { collectionYears } from '../src/pages/collections/CollectionHeader.js';
import { featuredCollections, resolveCollection } from '../src/pages/collections/data.js';
import { browseStateOf, paramsOf, toggleFilter } from '../src/pages/collections/browse-state.js';
import {
  collectionApi,
  collectionsWithThumbnails,
  POSTERS,
  SEARCH_COLLECTION,
} from './collection-api.js';
import { FakePublicApi, FIXTURES, json, notFound, resuming } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

const COLLECTIONS = FIXTURES.collections.items;

async function settled(queryClient: { isFetching: () => number }) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

/** The last collection-scoped search the page asked for. */
function lastScoped(api: FakePublicApi): URL | undefined {
  return api
    .calls('/search')
    .filter((url) => url.searchParams.get('limit') === '24')
    .at(-1);
}

describe('the collections index', () => {
  it('lists every collection by title with its count, image and description', async () => {
    const { api, queryClient } = renderSite('/collections');
    expect(await screen.findByText('Three collections · 20 works')).toBeVisible();
    const titles = (await screen.findAllByRole('heading', { level: 3 })).map((h) => h.textContent);
    expect(titles).toEqual([
      "Children's Books, 1900-1924",
      'Colorado in Photochrom, 1898-1905',
      'National Park Posters of the WPA Era',
    ]);
    const card = screen.getByRole('link', { name: /National Park Posters of the WPA Era/ });
    expect(card).toHaveAttribute('href', '/collections/wpa-national-park-posters');
    expect(within(card).getByText('6 works')).toBeVisible();
    await settled(queryClient);
    // Without B1, each card's image is its representative work's: one request per card.
    expect(api.requests.filter((url) => url.pathname.includes('/works/'))).toHaveLength(3);
    expect(await axeViolations()).toEqual([]);
  });

  it('takes card images from the API’s thumbnails when it has them (B1)', async () => {
    const api = new FakePublicApi().on('/collections', () => json(collectionsWithThumbnails()));
    const { queryClient } = renderSite('/collections', { api });
    await screen.findAllByRole('heading', { level: 3 });
    await settled(queryClient);
    expect(api.requests.some((url) => url.pathname.includes('/works/'))).toBe(false);
    const images = [...document.querySelectorAll('main img')].map((img) => img.getAttribute('src'));
    expect(images.every((src) => src?.includes('/full/!800,800/'))).toBe(true);
  });

  it('filters the collections as you type, and says when nothing matches', async () => {
    const user = userEvent.setup();
    renderSite('/collections');
    await screen.findAllByRole('heading', { level: 3 });
    const box = screen.getByRole('searchbox', { name: 'Filter collections' });
    await user.type(box, 'silkscreen');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'National Park Posters of the WPA Era',
    ]);
    expect(screen.getByText('1 of 3 shown')).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, 'dinosaurs');
    expect(screen.getByText('No collections match “dinosaurs”')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Show all collections' }));
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(3);
  });

  it('says so when the library has no collections yet', async () => {
    const api = new FakePublicApi().on('/collections', () => json({ items: [], nextCursor: null }));
    renderSite('/collections', { api });
    expect(await screen.findByText('No collections yet')).toBeVisible();
  });
});

describe('slug resolution', () => {
  it('finds a collection by slug, by id and regardless of case', () => {
    expect(resolveCollection(COLLECTIONS, 'wpa-national-park-posters')?.id).toBe(POSTERS.id);
    expect(resolveCollection(COLLECTIONS, POSTERS.id)?.slug).toBe(POSTERS.slug);
    expect(resolveCollection(COLLECTIONS, 'WPA-National-Park-Posters')?.id).toBe(POSTERS.id);
    expect(resolveCollection(COLLECTIONS, 'nope')).toBeUndefined();
  });

  it('opens a collection by its slug, from the list (an API that looks up ids only)', async () => {
    const { api, queryClient } = renderSite('/collections/wpa-national-park-posters', {
      api: collectionApi(),
    });
    expect(await screen.findByRole('heading', { level: 1, name: POSTERS.title })).toBeVisible();
    await settled(queryClient);
    expect(api.calls(`/collections/${POSTERS.slug}`)).toHaveLength(0);
    expect(document.title).toBe(`${POSTERS.title} · Cloud Digital Library`);
  });

  it('opens a collection by its id', async () => {
    renderSite(`/collections/${POSTERS.id}`, { api: collectionApi() });
    expect(await screen.findByRole('heading', { level: 1, name: POSTERS.title })).toBeVisible();
  });

  it('is "not found" for an unknown slug', async () => {
    renderSite('/collections/no-such-thing');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
    expect(document.querySelector('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  });
});

describe('a collection', () => {
  it('has the header: breadcrumbs, description, counts, dates, genres and actions', async () => {
    const { queryClient } = renderSite('/collections/wpa-national-park-posters', {
      api: collectionApi(),
    });
    const title = await screen.findByRole('heading', { level: 1, name: POSTERS.title });
    const header = title.closest('section');
    if (header === null) throw new Error('no header');
    const crumbs = within(header).getByRole('navigation', { name: 'breadcrumb' });
    expect(within(crumbs).getByRole('link', { name: 'Collections' })).toHaveAttribute(
      'href',
      '/collections',
    );
    expect(within(header).getByText(POSTERS.description)).toBeVisible();
    expect(await within(header).findByText('1936–1940')).toBeVisible();
    expect(within(header).getByText('Screen prints · Travel posters')).toBeVisible();
    expect(within(header).getByRole('link', { name: 'Browse all 6 works' })).toHaveAttribute(
      'href',
      `/search?f.collection=${POSTERS.id}`,
    );
    expect(within(header).getByRole('link', { name: 'IIIF collection' })).toHaveAttribute(
      'href',
      `https://api.example.org/api/v1/iiif/collections/${POSTERS.id}`,
    );
    await settled(queryClient);
    expect(await axeViolations()).toEqual([]);
  });

  it('shares its address, copying it where there is no share sheet', async () => {
    // user-event stands in for the clipboard.
    const user = userEvent.setup();
    renderSite('/collections/wpa-national-park-posters', { api: collectionApi() });
    await user.click(await screen.findByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Link copied')).toBeVisible();
    expect(await navigator.clipboard.readText()).toContain(
      '/collections/wpa-national-park-posters',
    );
  });

  it('lists its works from a search scoped to the collection', async () => {
    const { api } = renderSite('/collections/wpa-national-park-posters', { api: collectionApi() });
    const works = await screen.findByRole('region', { name: 'Works in this collection' });
    expect(await within(works).findByText('6 works')).toBeVisible();
    const first = SEARCH_COLLECTION.items[0];
    if (first === undefined) throw new Error('no works');
    const card = within(works).getByRole('link', {
      name: new RegExp((first.title ?? '').slice(0, 20)),
    });
    expect(card).toHaveAttribute('href', `/works/${first.id}`);
    // The cards do not repeat the collection's own name.
    expect(within(works).queryByText(new RegExp(POSTERS.title))).toBeNull();
    expect(lastScoped(api)?.searchParams.getAll('f.collection')).toEqual([POSTERS.id]);
  });

  it('filters by facets (AND), with chips, and keeps the filters in the URL', async () => {
    const user = userEvent.setup();
    const { api, router } = renderSite('/collections/wpa-national-park-posters', {
      api: collectionApi(),
    });
    const filters = await screen.findByRole('complementary', { name: 'Filters' });
    // Genre is folded until opened (S3).
    await user.click(await within(filters).findByRole('button', { name: 'Show genres' }));
    await user.click(within(filters).getByRole('checkbox', { name: 'Screen prints 6' }));
    await user.click(within(filters).getByRole('checkbox', { name: 'Travel posters 5' }));
    expect(router.state.location.search).toBe('?f.genre=Screen+prints&f.genre=Travel+posters');
    await waitFor(() => {
      expect(lastScoped(api)?.searchParams.getAll('f.genre')).toEqual([
        'Screen prints',
        'Travel posters',
      ]);
    });
    expect(lastScoped(api)?.searchParams.getAll('f.collection')).toEqual([POSTERS.id]);
    const chips = screen.getByRole('list', { name: 'Active filters' });
    expect(
      within(chips).getByRole('button', { name: 'Genre: Screen prints (remove)' }),
    ).toBeVisible();

    // A decade replaces the decade chosen before.
    await user.click(within(filters).getByRole('checkbox', { name: '1930s 6' }));
    await user.click(within(filters).getByRole('checkbox', { name: '1940s 2' }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.year')).toEqual([
      '1940-1949',
    ]);
    expect(await axeViolations()).toEqual([]);

    await user.click(within(chips).getByRole('button', { name: 'Genre: Screen prints (remove)' }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.genre')).toEqual([
      'Travel posters',
    ]);
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(router.state.location.search).toBe('');
    expect(screen.queryByRole('list', { name: 'Active filters' })).toBeNull();
  });

  it('folds long facets behind "Show more" on an API before Facets v2', async () => {
    const user = userEvent.setup();
    renderSite('/collections/wpa-national-park-posters', { api: collectionApi() });
    const filters = await screen.findByRole('complementary', { name: 'Filters' });
    const subject = await within(filters).findByRole('group', { name: 'Subject' });
    const count = SEARCH_COLLECTION.facets.subject.length;
    expect(within(subject).getAllByRole('checkbox')).toHaveLength(5);
    await user.click(
      within(subject).getByRole('button', { name: `Show ${String(count - 5)} more` }),
    );
    expect(within(subject).getAllByRole('checkbox')).toHaveLength(count);
  });

  it('lists the rest of a long facet in the "more" dialog, scoped to the collection', async () => {
    const user = userEvent.setup();
    const type = [{ value: 'Image', label: 'Image', count: SEARCH_COLLECTION.total }];
    const api = new FakePublicApi()
      .on('/search', () =>
        json({ ...SEARCH_COLLECTION, facets: { ...SEARCH_COLLECTION.facets, place: [], type } }),
      )
      .on('/search/facets/:facet', (_url, { facet }) =>
        json({
          facet,
          values: SEARCH_COLLECTION.facets.subject,
          total: SEARCH_COLLECTION.facets.subject.length,
          nextOffset: null,
        }),
      );
    const { router } = renderSite('/collections/wpa-national-park-posters', { api });
    const filters = await screen.findByRole('complementary', { name: 'Filters' });
    const subject = await within(filters).findByRole('group', { name: 'Subject' });
    const count = SEARCH_COLLECTION.facets.subject.length;
    expect(within(subject).getAllByRole('checkbox')).toHaveLength(5);
    await user.click(within(subject).getByRole('button', { name: 'More subjects…' }));
    const dialog = await screen.findByRole('dialog', { name: 'All subjects' });
    await waitFor(() => {
      expect(within(dialog).getAllByRole('checkbox')).toHaveLength(count);
    });
    const asked = api.calls('/search/facets/subject').at(-1)?.searchParams;
    expect(asked?.getAll('f.collection')).toEqual([POSTERS.id]);
    const last = SEARCH_COLLECTION.facets.subject.at(-1);
    if (last === undefined) throw new Error('no subjects');
    const works = `${String(last.count)} ${last.count === 1 ? 'work' : 'works'}`;
    await user.click(within(dialog).getByRole('checkbox', { name: `${last.label} (${works})` }));
    expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
      last.value,
    ]);
  });

  it('searches within the collection and sorts', async () => {
    const user = userEvent.setup();
    const { api, router } = renderSite('/collections/wpa-national-park-posters', {
      api: collectionApi(),
    });
    const sort = await screen.findByRole('combobox', { name: 'Sort' });
    expect(sort).toHaveValue('title');
    // Without B1 only relevance (with words) and title are offered.
    expect(
      within(sort)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Title A–Z']);
    const box = within(screen.getByRole('search', { name: 'This collection' })).getByRole(
      'searchbox',
      { name: 'Search within this collection' },
    );
    await user.type(box, 'yellowstone{Enter}');
    expect(router.state.location.search).toBe('?q=yellowstone');
    await waitFor(() => {
      expect(lastScoped(api)?.searchParams.get('q')).toBe('yellowstone');
    });
    expect(sort).toHaveValue('relevance');
    await user.selectOptions(sort, 'title');
    expect(router.state.location.search).toBe('?q=yellowstone&sort=title');
    await waitFor(() => {
      expect(lastScoped(api)?.searchParams.get('sort')).toBe('title');
    });
  });

  it('offers the date sorts on an API with B1', async () => {
    const api = collectionApi().on('/collections', () => json(collectionsWithThumbnails()));
    renderSite('/collections/wpa-national-park-posters', { api });
    const sort = await screen.findByRole('combobox', { name: 'Sort' });
    expect(
      within(sort)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Title A–Z', 'Oldest first', 'Newest first', 'Recently added']);
  });

  it('switches between grid and list, kept in the URL', async () => {
    const user = userEvent.setup();
    const { router } = renderSite('/collections/wpa-national-park-posters', {
      api: collectionApi(),
    });
    const grid = await screen.findByRole('button', { name: 'Grid view' });
    expect(grid).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'List view' }));
    expect(router.state.location.search).toBe('?view=list');
    expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await axeViolations()).toEqual([]);
  });

  it('pages on with "Show more"', async () => {
    const user = userEvent.setup();
    const [a, b, ...rest] = SEARCH_COLLECTION.items;
    const api = collectionApi().on('/search', (url) => {
      if (!url.searchParams.has('f.collection')) return json(FIXTURES.search);
      return json(
        url.searchParams.get('cursor') === 'page-2'
          ? { ...SEARCH_COLLECTION, items: rest, nextCursor: null }
          : { ...SEARCH_COLLECTION, items: [a, b], nextCursor: 'page-2' },
      );
    });
    renderSite('/collections/wpa-national-park-posters', { api });
    const works = await screen.findByRole('region', { name: 'Works in this collection' });
    expect(await within(works).findByText('Showing 2 of 6')).toBeVisible();
    expect(within(works).getAllByRole('listitem')).toHaveLength(2);
    await user.click(within(works).getByRole('button', { name: 'Show more' }));
    await waitFor(() => {
      expect(within(works).getAllByRole('listitem')).toHaveLength(6);
    });
    expect(within(works).queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(api.calls('/search').some((url) => url.searchParams.get('cursor') === 'page-2')).toBe(
      true,
    );
  });

  it('says when no works match, with a way back', async () => {
    const user = userEvent.setup();
    const api = collectionApi().on('/search', (url) =>
      url.searchParams.has('q')
        ? json({ ...SEARCH_COLLECTION, total: 0, items: [], nextCursor: null })
        : json(SEARCH_COLLECTION),
    );
    const { router } = renderSite('/collections/wpa-national-park-posters?q=zzz', { api });
    expect(await screen.findByText('No works match')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(router.state.location.search).toBe('');
  });

  it('opens the filters in a sheet on narrow screens', async () => {
    const user = userEvent.setup();
    renderSite('/collections/wpa-national-park-posters?f.genre=Posters', { api: collectionApi() });
    await user.click(await screen.findByRole('button', { name: /^Filters/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Filters' });
    expect(await within(sheet).findByRole('checkbox', { name: 'Posters 1' })).toBeChecked();
  });

  it('shows the problem when the collections cannot be loaded', async () => {
    const api = new FakePublicApi().on('/collections', () => notFound());
    renderSite('/collections/wpa-national-park-posters', { api });
    expect(await screen.findByRole('alert')).toBeVisible();
  });

  it('says the library is waking up while the database resumes', async () => {
    const api = new FakePublicApi().on('/collections', () => resuming());
    renderSite('/collections/wpa-national-park-posters', { api });
    expect(await screen.findByRole('heading', { name: 'The library is waking up' })).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });
});

describe('collection helpers', () => {
  it('features site.json’s slugs in order, else the featured ones first', () => {
    expect(featuredCollections(COLLECTIONS, undefined).map((c) => c.slug)).toEqual([
      'colorado-photochroms',
      'childrens-books',
      'wpa-national-park-posters',
    ]);
    expect(
      featuredCollections(COLLECTIONS, ['wpa-national-park-posters']).map((c) => c.slug),
    ).toEqual(['wpa-national-park-posters']);
  });

  it('filters collections on every word of title and description', () => {
    expect(filterCollections(COLLECTIONS, 'Oz').map((c) => c.slug)).toEqual(['childrens-books']);
    expect(filterCollections(COLLECTIONS, 'colorado silver').map((c) => c.slug)).toEqual([
      'colorado-photochroms',
    ]);
    expect(filterCollections(COLLECTIONS, '  ')).toHaveLength(3);
  });

  it('dates a collection exactly with every work in hand, else by decades', () => {
    expect(collectionYears(SEARCH_COLLECTION)).toBe('1936–1940');
    expect(
      collectionYears({ ...SEARCH_COLLECTION, items: SEARCH_COLLECTION.items.slice(0, 2) }),
    ).toBe('1930s–1940s');
    expect(
      collectionYears({
        ...SEARCH_COLLECTION,
        items: [],
        facets: { ...SEARCH_COLLECTION.facets, year: [] },
      }),
    ).toBeUndefined();
  });

  it('round-trips its browse state through the URL', () => {
    const params = new URLSearchParams(
      'q=park&f.subject=Geysers&f.subject=Deer&f.year=1930-1939&sort=title&view=list&f.collection=x',
    );
    const state = browseStateOf(params);
    expect(state).toEqual({
      q: 'park',
      filters: { subject: ['Geysers', 'Deer'], year: '1930-1939' },
      sort: 'title',
      view: 'list',
    });
    expect(browseStateOf(paramsOf(state))).toEqual(state);
    expect(browseStateOf(new URLSearchParams('sort=bogus&view=tiles'))).toEqual({
      q: '',
      filters: {},
      sort: undefined,
      view: 'grid',
    });
    expect(toggleFilter({ subject: ['Deer'] }, 'subject', 'Deer')).toEqual({ subject: [] });
  });
});
