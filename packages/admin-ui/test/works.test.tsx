import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { facetFiltersOf, selectedLabels } from '../src/pages/works/facets.js';
import { collection, FakeAdminApi, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

function apiWithWorks() {
  const api = new FakeAdminApi();
  api.addWork(
    work({
      id: IDS.w1,
      accessionNumber: 'PHC-0001',
      title: 'Boulder, Colorado',
      visibility: 'public',
      published: true,
      representativeFileSetId: IDS.f1,
      yearStart: 1898,
      yearEnd: 1905,
    }),
  );
  api.addWork(work({ id: IDS.w2, accessionNumber: 'MS-0002', title: 'A diary', yearStart: 1901 }));
  return api;
}

function problemResponse(status: number) {
  return () =>
    Response.json(
      { type: 'urn:cdl:problem:internal', title: 'internal', status, detail: 'Boom' },
      { status, headers: { 'content-type': 'application/problem+json' } },
    );
}

/** Makes `useIsMobile` report a phone-sized viewport. */
function phoneViewport() {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query.includes('max-width'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Two works, one in a collection, with genres and dates for the facets. */
function apiWithFacets() {
  const api = apiWithWorks();
  const boulder = api.works.get(IDS.w1);
  if (boulder) {
    api.works.set(IDS.w1, {
      ...boulder,
      mods: {
        titleInfo: [{ title: 'Boulder, Colorado' }],
        genre: [{ value: 'photochrom prints' }],
      },
    });
  }
  api.addCollection(collection({ id: IDS.c1, title: 'Colorado in Photochrom' }));
  api.memberships.set(IDS.c1, new Set([IDS.w1]));
  return api;
}

describe('works facets', () => {
  it('counts every facet, filters from the URL and the panel, and clears all', async () => {
    const api = apiWithFacets();
    const { container, router } = renderApp('/works', api);
    const filters = await screen.findByRole('region', { name: 'Filters' });
    const visibility = await within(filters).findByRole('group', { name: 'Visibility' });
    expect(
      await within(visibility).findByRole('checkbox', { name: 'Public (1 work)' }),
    ).not.toBeChecked();
    expect(
      within(visibility).getByRole('checkbox', { name: 'Private (1 work)' }),
    ).toBeInTheDocument();
    expect(
      within(visibility).getByRole('checkbox', { name: 'Institution (0 works)' }),
    ).toBeInTheDocument();
    const collections = within(filters).getByRole('group', { name: 'Collection' });
    expect(
      within(collections).getByRole('checkbox', { name: 'Colorado in Photochrom (1 work)' }),
    ).toBeInTheDocument();
    const dates = within(filters).getByRole('group', { name: 'Date' });
    expect(within(dates).getByRole('checkbox', { name: '1890s (1 work)' })).toBeInTheDocument();
    expect(within(dates).getByRole('checkbox', { name: '1900s (2 works)' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 works');
    expect(within(filters).queryByRole('button', { name: 'Clear all filters' })).toBeNull();

    await userEvent.click(
      within(collections).getByRole('checkbox', { name: 'Colorado in Photochrom (1 work)' }),
    );
    await waitFor(() => {
      expect(router.state.location.search).toBe(`?collection=${IDS.c1}`);
    });
    expect(api.requestsTo('GET', '/works').at(-1)?.query.getAll('f.collection')).toEqual([IDS.c1]);
    expect(await screen.findByRole('status')).toHaveTextContent(
      '1 work matches · filtered by Colorado in Photochrom',
    );
    expect(screen.queryByRole('link', { name: 'A diary' })).toBeNull();
    // Export takes one collection, so the export form gets it.
    expect(screen.getByRole('link', { name: 'Export results' })).toHaveAttribute(
      'href',
      `/exports?collection=${IDS.c1}`,
    );

    // Single-valued facets swap their value.
    await userEvent.click(within(visibility).getByRole('checkbox', { name: /^Private/ }));
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('visibility')).toBe('private');
    });
    expect(await screen.findByText('No matching works')).toBeInTheDocument();
    await userEvent.click(within(visibility).getByRole('checkbox', { name: /^Public/ }));
    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).get('visibility')).toBe('public');
    });
    expect(await screen.findByRole('link', { name: 'Boulder, Colorado' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Export' })).toHaveAttribute(
      'href',
      `/exports?collection=${IDS.c1}`,
    );
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(within(filters).getByRole('button', { name: 'Clear all filters' }));
    await waitFor(() => {
      expect(router.state.location.search).toBe('');
    });
    expect(await screen.findByRole('link', { name: 'A diary' })).toBeInTheDocument();
  });

  it('reads the filters from the URL and keeps a selected value with no matches listed', async () => {
    const api = apiWithFacets();
    renderApp('/works?genre=maps&published=true&q=boulder', api);
    const filters = await screen.findByRole('region', { name: 'Filters' });
    const genre = await within(filters).findByRole('group', { name: 'Genre' });
    expect(within(genre).getByRole('checkbox', { name: 'maps (0 works)' })).toBeChecked();
    expect(within(filters).getByRole('checkbox', { name: 'Published (0 works)' })).toBeChecked();
    const request = api.requestsTo('GET', '/works').at(-1)?.query;
    expect(request?.getAll('f.genre')).toEqual(['maps']);
    expect(request?.get('f.published')).toBe('true');
    expect(request?.get('q')).toBe('boulder');
    expect(
      await screen.findByText('No work matches every filter. Clear some, or try other keywords.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show all works' }));
    expect(await screen.findByRole('link', { name: 'A diary' })).toBeInTheDocument();
  });

  it('opens the filters in a sheet on a phone', async () => {
    phoneViewport();
    const api = apiWithFacets();
    const { router } = renderApp('/works', api);
    await screen.findByRole('link', { name: 'A diary' });
    expect(screen.queryByRole('region', { name: 'Filters' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const sheet = await screen.findByRole('dialog', { name: 'Filter works' });
    await userEvent.click(within(sheet).getByRole('checkbox', { name: /^Published/ }));
    await waitFor(() => {
      expect(router.state.location.search).toBe('?published=true');
    });
    await userEvent.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: /Filters \(1\)/ })).toBeInTheDocument();
  });
});

describe('works list', () => {
  it('shows thumbnails, years and publishing state, and counts a lone page', async () => {
    const { container } = renderApp('/works', apiWithWorks());
    const boulder = await screen.findByRole('link', { name: 'Boulder, Colorado' });
    const table = screen.getByRole('table', { name: 'Works' });
    const row = boulder.closest('tr');
    expect(row).not.toBeNull();
    // The thumbnail and the years come from the full record, fetched per row.
    await waitFor(() => {
      expect(row?.querySelector('img')?.getAttribute('src')).toContain(IDS.f1);
    });
    expect(within(row as HTMLElement).getByText('1898–1905')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('Public')).toBeInTheDocument();
    expect(within(row as HTMLElement).queryByText('Not published')).toBeNull();

    const diary = within(table).getByRole('link', { name: 'A diary' }).closest('tr');
    expect(within(diary as HTMLElement).getByText('Not published')).toBeInTheDocument();
    expect(await within(diary as HTMLElement).findByText('1901–')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 works');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('switches to the grid and keeps the view in the URL', async () => {
    const { container, router } = renderApp('/works', apiWithWorks());
    await screen.findByRole('link', { name: 'Boulder, Colorado' });
    const view = screen.getByRole('group', { name: 'View' });
    expect(within(view).getByRole('button', { name: 'Table' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await userEvent.click(within(view).getByRole('button', { name: 'Grid' }));
    expect(router.state.location.search).toBe('?view=grid');
    expect(screen.queryByRole('table')).toBeNull();
    const cards = screen.getByRole('region', { name: 'Works' });
    expect(within(cards).getByRole('link', { name: 'Boulder, Colorado' })).toHaveAttribute(
      'href',
      `/works/${IDS.w1}`,
    );
    expect(within(cards).getAllByRole('listitem')).toHaveLength(2);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('searches from the URL and from the sidebar, and clears a search with no match', async () => {
    const api = apiWithWorks();
    const { router } = renderApp('/works?q=diary', api);
    const search = await screen.findByRole('searchbox', { name: 'Search works' });
    expect(search).toHaveValue('diary');
    expect(await screen.findByRole('link', { name: 'A diary' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Boulder, Colorado' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Export results' })).toHaveAttribute(
      'href',
      '/exports?q=diary',
    );

    // The sidebar's search opens /works?q=… while the list is open.
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search all works' }), 'zzz{Enter}');
    await waitFor(() => {
      expect(search).toHaveValue('zzz');
    });
    expect(await screen.findByText('No matching works')).toBeInTheDocument();
    expect(api.requestsTo('GET', '/works').map((r) => r.query.get('q'))).toContain('zzz');

    await userEvent.click(screen.getByRole('button', { name: 'Show all works' }));
    expect(await screen.findByRole('link', { name: 'Boulder, Colorado' })).toBeInTheDocument();
    expect(search).toHaveValue('');
    await userEvent.type(search, 'boulder');
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveValue('');
    await waitFor(() => {
      expect(router.state.location.search).toBe('');
    });
  });

  it('says when there are no works yet', async () => {
    renderApp('/works', new FakeAdminApi());
    expect(await screen.findByText('No works yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Export' })).toHaveAttribute('href', '/exports');
  });

  it('shows a failed load with Retry', async () => {
    const api = apiWithWorks();
    api.overrides.set('GET /works', problemResponse(500));
    renderApp('/works', api);
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Boulder, Colorado' })).toBeInTheDocument();
  });

  it('pages with keyset cursors', async () => {
    const api = apiWithWorks();
    api.overrides.set('GET /works', () =>
      Response.json({
        items: [
          {
            id: IDS.w1,
            accessionNumber: 'PHC-0001',
            title: 'Boulder, Colorado',
            workType: 'image',
            visibility: 'public',
            published: true,
            version: 1,
            updatedAt: '2026-10-08T12:00:00.000Z',
          },
        ],
        nextCursor: 'page-2',
      }),
    );
    renderApp('/works', api);
    await screen.findByRole('link', { name: 'Boulder, Colorado' });
    expect(screen.getByRole('status')).toHaveTextContent('1 work on page 1 · more follow');
    const pager = screen.getByRole('navigation', { name: 'Pages' });
    await userEvent.click(within(pager).getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(api.requestsTo('GET', '/works').at(-1)?.query.get('cursor')).toBe('page-2');
    });
    expect(await screen.findByRole('link', { name: 'A diary' })).toBeInTheDocument();
    expect(within(pager).getByRole('button', { name: 'Previous' })).toBeEnabled();
  });

  it('lists works as rows on a phone, without the view switch', async () => {
    phoneViewport();
    const { container } = renderApp('/works', apiWithWorks());
    const list = await screen.findByRole('region', { name: 'Works' });
    expect(
      await within(list).findByRole('link', { name: 'Boulder, Colorado' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('create work', () => {
  it('sends the chosen work type and visibility', async () => {
    const api = new FakeAdminApi();
    const { container, router } = renderApp('/works/new', api);
    await userEvent.type(await screen.findByLabelText(/^Accession number/), 'COU-NEW-2');
    await userEvent.type(screen.getByLabelText(/^Title/), 'A new map');
    await userEvent.click(screen.getByRole('combobox', { name: 'Work type' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Document' }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Visibility' }));
    await userEvent.click(await screen.findByRole('option', { name: /Public/ }));
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Create work' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/works/${IDS.w2}`);
    });
    expect(api.requestsTo('POST', '/works')[0]?.body).toMatchObject({
      accessionNumber: 'COU-NEW-2',
      workType: 'document',
      visibility: 'public',
    });
  });

  it('marks a duplicate accession number on its field', async () => {
    const api = apiWithWorks();
    renderApp('/works/new', api);
    const accession = await screen.findByLabelText(/^Accession number/);
    await userEvent.type(accession, 'PHC-0001');
    await userEvent.type(screen.getByLabelText(/^Title/), 'Boulder again');
    await userEvent.click(screen.getByRole('button', { name: 'Create work' }));
    expect(
      await screen.findByText('Another work already has this accession number.'),
    ).toBeInTheDocument();
    expect(accession).toHaveAttribute('aria-invalid', 'true');
    expect(accession).toHaveAccessibleDescription(
      'Another work already has this accession number.',
    );
  });

  it('explains other failures and lets Cancel go back to the list', async () => {
    const api = new FakeAdminApi();
    api.overrides.set('POST /works', problemResponse(500));
    const { router } = renderApp('/works/new', api);
    await userEvent.type(await screen.findByLabelText(/^Accession number/), 'COU-NEW-3');
    await userEvent.type(screen.getByLabelText(/^Title/), 'A failing work');
    await userEvent.click(screen.getByRole('button', { name: 'Create work' }));
    expect(await screen.findByText('The work was not created')).toBeInTheDocument();
    expect(screen.getByText('Boom')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(router.state.location.pathname).toBe('/works');
  });
});

// The Met works on demo bring BCE decades (`-3650--3641`) to the Date facet.
describe('the Date facet', () => {
  it('keeps a BCE decade from the URL and names it', () => {
    const filters = facetFiltersOf(new URLSearchParams('year=-3650--3641'));
    expect(filters).toEqual({ year: '-3650--3641' });
    expect(selectedLabels(filters, undefined, new Map())).toEqual(['3650–3641 BCE']);
    expect(selectedLabels({ year: '1890-1899' }, undefined, new Map())).toEqual(['1890s']);
    expect(facetFiltersOf(new URLSearchParams('year=--3650'))).toEqual({});
  });
});

describe('bulk actions on the works list (ADR 0044)', () => {
  it('publishes the ticked works and adds them to a collection', async () => {
    const api = apiWithWorks();
    api.addCollection(collection({ id: IDS.c1, slug: 'mountains', title: 'Mountains' }));
    const { container } = renderApp('/works', api);
    const table = await screen.findByRole('table', { name: 'Works' });
    await within(table).findByText('Boulder, Colorado');
    expect(screen.queryByRole('group', { name: 'Bulk actions' })).toBeNull();

    await userEvent.click(
      within(table).getByRole('checkbox', { name: 'Select every work on this page' }),
    );
    const bar = await screen.findByRole('group', { name: 'Bulk actions' });
    expect(bar).toHaveTextContent('2 selected');
    await userEvent.click(
      within(table).getByRole('checkbox', { name: 'Select Boulder, Colorado' }),
    );
    expect(bar).toHaveTextContent('1 selected');
    expect(
      within(table).getByRole('checkbox', { name: 'Select every work on this page' }),
    ).toHaveAttribute('aria-checked', 'mixed');
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(within(bar).getByRole('button', { name: 'Publish' }));
    expect(await screen.findByText('Published 1 work.')).toBeInTheDocument();
    expect(api.requestsTo('POST', '/works/publish').map((r) => r.body)).toEqual([
      { workIds: [IDS.w2] },
    ]);
    expect(api.works.get(IDS.w2)?.published).toBe(true);
    // Done: the selection is cleared.
    await waitFor(() => {
      expect(screen.queryByRole('group', { name: 'Bulk actions' })).toBeNull();
    });

    await userEvent.click(
      within(table).getByRole('checkbox', { name: 'Select every work on this page' }),
    );
    await userEvent.click(
      within(await screen.findByRole('group', { name: 'Bulk actions' })).getByRole('button', {
        name: 'Add to collection…',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Add to a collection' });
    const add = within(dialog).getByRole('button', { name: 'Add' });
    expect(add).toBeDisabled();
    await userEvent.type(within(dialog).getByRole('combobox', { name: 'Collection' }), 'Moun');
    await userEvent.click(await screen.findByRole('option', { name: /Mountains/ }));
    await userEvent.click(add);
    expect(await screen.findByText('Added to Mountains: 2 works.')).toBeInTheDocument();
    expect(api.requestsTo('POST', `/collections/${IDS.c1}/add-works`).map((r) => r.body)).toEqual([
      { workIds: [IDS.w1, IDS.w2] },
    ]);
    expect([...(api.memberships.get(IDS.c1) ?? [])].sort()).toEqual([IDS.w1, IDS.w2]);
  });

  it('offers no selection to viewers', async () => {
    const api = apiWithWorks().as('viewer');
    renderApp('/works', api);
    const table = await screen.findByRole('table', { name: 'Works' });
    await within(table).findByText('Boulder, Colorado');
    expect(within(table).queryAllByRole('checkbox')).toEqual([]);
  });
});
