import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { facetKey, hasValue, parseSearch, toggled } from '../src/pages/search/state.js';
import { FakePublicApi, FIXTURES, json } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

/**
 * Facets v2 on the search screen (S3, ADR 0054): the board's order (Collection, Type, Date,
 * Place, Subject, Name, Genre folded, Language), types ORed, places, and the "more" dialog.
 */

const PLACES = [
  { value: 'Colorado', label: 'Colorado', count: 9 },
  { value: 'Pikes Peak (Colo.)', label: 'Pikes Peak (Colo.)', count: 2 },
];
const TYPES = [
  { value: 'Image', label: 'Image', count: 18 },
  { value: 'Video', label: 'Video', count: 3 },
  { value: 'Audio', label: 'Audio', count: 2 },
];
const SUBJECTS = Array.from({ length: 120 }, (_, n) => ({
  value: n === 60 ? 'Folk (Music)' : `Subject ${String(n).padStart(3, '0')}`,
  label: n === 60 ? 'Folk (Music)' : `Subject ${String(n).padStart(3, '0')}`,
  count: 120 - n,
}));

/** The browse answer with the facets an API with Facets v2 adds, and `/search/facets`. */
function facetsApi() {
  const api = new FakePublicApi().on('/search', () =>
    json({ ...FIXTURES.search, facets: { ...FIXTURES.search.facets, place: PLACES, type: TYPES } }),
  );
  return api.on('/search/facets/:facet', (url, { facet }) => {
    const prefix = url.searchParams.get('prefix')?.toLowerCase();
    const sorted =
      url.searchParams.get('sort') === 'alpha'
        ? [...SUBJECTS].sort((a, b) => a.value.localeCompare(b.value))
        : SUBJECTS;
    const values = sorted.filter(
      (v) =>
        prefix === undefined ||
        v.value
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .some((w) => w.startsWith(prefix)),
    );
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const page = values.slice(offset, offset + 50);
    return json({
      facet,
      values: page,
      total: values.length,
      nextOffset: offset + 50 < values.length ? offset + 50 : null,
    });
  });
}

const filters = () => screen.getByRole('complementary', { name: 'Filters' });

describe('facet values in any spelling', () => {
  it('are one value apart from case, whitespace and a trailing period', () => {
    expect(facetKey(' Musical  Instruments. ')).toBe('musical instruments');
    expect(facetKey('Paris (Tex.)')).not.toBe(facetKey('Paris (France)'));
    expect(hasValue(['folk (music)'], 'Folk (Music)')).toBe(true);
    const on = toggled({ subject: ['folk (music)'] }, 'subject', 'Folk (Music)', true);
    expect(on.subject).toEqual(['Folk (Music)']);
    expect(toggled(on, 'subject', 'FOLK (MUSIC)', false).subject).toBeUndefined();
  });

  it('reads places and types from the URL, leaving out unknown types', () => {
    const state = parseSearch(
      new URLSearchParams('f.place=Colorado&f.type=Audio&f.type=Sound&f.type=Video'),
    );
    expect(state.filters).toEqual({ place: ['Colorado'], type: ['Audio', 'Video'] });
  });
});

describe('the facet panel with Facets v2', () => {
  it('lists the facets in the board’s order, Genre folded', async () => {
    renderSite('/search', { api: facetsApi() });
    const panel = filters();
    await within(panel).findByRole('checkbox', { name: 'Audio (2 works)' });
    const groups = within(panel)
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(groups).toEqual([
      'Collection',
      'Type',
      'Date',
      'Place',
      'Subject',
      'Name',
      'Genre',
      'Language',
    ]);
    expect(within(panel).getByRole('button', { name: 'Genre' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(within(panel).queryByRole('checkbox', { name: /^Photochrom prints/ })).toBeNull();
    expect(await axeViolations()).toEqual([]);
  });

  it('chooses audio or video with one click each, ORed', async () => {
    const user = userEvent.setup();
    const api = facetsApi();
    const { router } = renderSite('/search', { api });
    const panel = filters();
    await user.click(await within(panel).findByRole('checkbox', { name: 'Audio (2 works)' }));
    await user.click(within(panel).getByRole('checkbox', { name: 'Video (3 works)' }));
    expect(router.state.location.search).toBe('?f.type=Audio&f.type=Video');
    await waitFor(() => {
      expect(api.calls('/search').at(-1)?.searchParams.getAll('f.type')).toEqual([
        'Audio',
        'Video',
      ]);
    });
    const chips = screen.getByRole('list', { name: 'Active filters' });
    expect(within(chips).getByRole('button', { name: 'Remove filter Type: Audio' })).toBeVisible();
  });

  it('filters by place', async () => {
    const user = userEvent.setup();
    const { router } = renderSite('/search', { api: facetsApi() });
    await user.click(
      await within(filters()).findByRole('checkbox', { name: 'Pikes Peak (Colo.) (2 works)' }),
    );
    expect(router.state.location.search).toBe('?f.place=Pikes+Peak+%28Colo.%29');
  });

  it('shows a value chosen in another spelling as checked, once', async () => {
    renderSite('/search?f.place=pikes%20peak%20(colo.)', { api: facetsApi() });
    const checked = await within(filters()).findByRole('checkbox', {
      name: 'Pikes Peak (Colo.) (2 works)',
    });
    expect(checked).toBeChecked();
    expect(within(filters()).getAllByRole('checkbox', { name: /pikes peak/i })).toHaveLength(1);
  });
});

describe('the "more" dialog', () => {
  it('lists every value for the search, filters as typed, sorts A to Z and pages', async () => {
    const user = userEvent.setup();
    const api = facetsApi();
    const { router } = renderSite('/search?q=music&f.type=Audio', { api });
    const panel = filters();
    await user.click(await within(panel).findByRole('button', { name: 'More subjects…' }));
    const dialog = await screen.findByRole('dialog', { name: 'All subjects' });
    expect(await within(dialog).findByText('50 of 120 subjects')).toBeVisible();
    const asked = api.calls('/search/facets/subject').at(-1)?.searchParams;
    expect(asked?.get('q')).toBe('music');
    expect(asked?.getAll('f.type')).toEqual(['Audio']);
    expect(asked?.get('sort')).toBe('count');

    await user.click(within(dialog).getByRole('button', { name: 'Show more subjects' }));
    expect(await within(dialog).findByText('100 of 120 subjects')).toBeVisible();
    expect(api.calls('/search/facets/subject').at(-1)?.searchParams.get('offset')).toBe('50');

    await user.type(within(dialog).getByRole('searchbox', { name: 'Filter subjects' }), 'folk');
    expect(await within(dialog).findByText('1 subject')).toBeVisible();
    const folk = within(dialog).getByRole('checkbox', { name: 'Folk (Music) (60 works)' });
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(1);
    expect(api.calls('/search/facets/subject').at(-1)?.searchParams.get('prefix')).toBe('folk');
    expect(await axeViolations()).toEqual([]);

    await user.click(folk);
    expect(new URLSearchParams(router.state.location.search).getAll('f.subject')).toEqual([
      'Folk (Music)',
    ]);
    expect(within(dialog).getByRole('checkbox', { name: 'Folk (Music) (60 works)' })).toBeChecked();

    await user.clear(within(dialog).getByRole('searchbox', { name: 'Filter subjects' }));
    await user.click(within(dialog).getByRole('button', { name: 'A–Z' }));
    await waitFor(() => {
      expect(api.calls('/search/facets/subject').at(-1)?.searchParams.get('sort')).toBe('alpha');
    });
    expect(within(dialog).getByRole('button', { name: 'A–Z' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('says when nothing begins as typed', async () => {
    const user = userEvent.setup();
    renderSite('/search', { api: facetsApi() });
    await user.click(await within(filters()).findByRole('button', { name: 'More subjects…' }));
    const dialog = await screen.findByRole('dialog', { name: 'All subjects' });
    await user.type(within(dialog).getByRole('searchbox', { name: 'Filter subjects' }), 'zebra');
    expect(
      await within(dialog).findByText('No subjects with words beginning “zebra”.'),
    ).toBeVisible();
  });
});
