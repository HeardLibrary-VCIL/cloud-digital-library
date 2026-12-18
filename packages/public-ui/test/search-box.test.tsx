import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TYPING_PAUSE_MS } from '../src/components/SearchBox.js';
import { collectionApi } from './collection-api.js';
import { FIXTURES, FakePublicApi, notFound, SUGGESTIONS } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

/**
 * The search box as an ARIA combobox (S4, ADR 0053; the APG's list autocomplete): typing
 * suggests headings a moment after it pauses, the keyboard moves through them while the focus
 * stays in the input, Enter or a click chooses one (a facet filter, or the work), and Enter with
 * none chosen searches.
 */

const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 150)));

const headerBox = () =>
  within(screen.getByRole('search', { name: 'Site' })).getByRole('combobox', {
    name: 'Search the collections',
  });

async function typeAndPause(text: string, path = '/about', api = new FakePublicApi()) {
  const user = userEvent.setup();
  const site = renderSite(path, { api });
  await user.type(headerBox(), text);
  await pause();
  return { ...site, user };
}

const options = () =>
  within(screen.getByRole('listbox', { name: 'Suggestions' })).getAllByRole('option');

describe('SearchBox suggestions', () => {
  it('is a combobox that lists suggestions after a pause, announced to screen readers', async () => {
    const user = userEvent.setup();
    const { api } = renderSite('/about');
    const box = headerBox();
    expect(box).toHaveAttribute('aria-autocomplete', 'list');
    expect(box).toHaveAttribute('aria-expanded', 'false');
    const listId = box.getAttribute('aria-controls') ?? '';
    expect(document.getElementById(listId)).toHaveAttribute('role', 'listbox');
    expect(screen.queryByRole('listbox')).toBeNull();

    await user.type(box, 'rabbit');
    // Nothing is asked while typing; one request once typing pauses.
    expect(api.calls('/suggest')).toHaveLength(0);
    await pause();
    expect(api.calls('/suggest').map((url) => url.searchParams.get('q'))).toEqual(['rabbit']);
    expect(await screen.findByRole('listbox', { name: 'Suggestions' })).toBeVisible();
    expect(box).toHaveAttribute('aria-expanded', 'true');
    expect(options().map((option) => option.getAttribute('aria-label'))).toEqual([
      'Rabbits--Juvenile fiction, Subject · 3 works',
      `${FIXTURES.workBook.title}, Title`,
      'Rabbit tales, Title · 2 works',
      `${FIXTURES.collections.items[0]?.title ?? ''}, Collection · 12 works`,
    ]);
    // A polite live region says how many there are.
    const live = screen.getByRole('search', { name: 'Site' }).querySelector('[aria-live="polite"]');
    expect(live).toHaveTextContent('4 suggestions; use the up and down arrow keys to choose');
    // Searching itself waits for Enter (whole words).
    expect(api.calls('/search')).toHaveLength(0);
    expect(await axeViolations()).toEqual([]);
  });

  it('moves through the suggestions with the arrow keys, the focus staying in the box', async () => {
    const { user } = await typeAndPause('rab');
    const box = headerBox();
    await screen.findByRole('listbox', { name: 'Suggestions' });
    const selected = () => options().findIndex((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected()).toBe(-1);
    expect(box).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe(0);
    expect(box).toHaveAttribute('aria-activedescendant', options()[0]?.id);
    expect(box).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(selected()).toBe(2);
    await user.keyboard('{ArrowUp}');
    expect(selected()).toBe(1);
    await user.keyboard('{ArrowUp}{ArrowUp}');
    // Up from the first wraps to the last, Down from the last to the first.
    expect(selected()).toBe(SUGGESTIONS.length - 1);
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe(0);
    // Escape closes the list and keeps the text; Down opens it again.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box).toHaveAttribute('aria-expanded', 'false');
    expect(box).not.toHaveAttribute('aria-activedescendant');
    expect(box).toHaveValue('rab');
    await user.keyboard('{ArrowDown}');
    await pause();
    expect(await screen.findByRole('listbox', { name: 'Suggestions' })).toBeVisible();
  });

  it('applies a subject as the facet filter of a new search on Enter', async () => {
    const { user, router } = await typeAndPause('rab', '/search?f.genre=Books&sort=title');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await user.keyboard('{ArrowDown}{Enter}');
    expect(router.state.location.pathname).toBe('/search');
    expect([...new URLSearchParams(router.state.location.search)]).toEqual([
      ['f.subject', 'Rabbits--Juvenile fiction'],
    ]);
    expect(headerBox()).toHaveValue('');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens the work of a title held by one work, on a click', async () => {
    const { user, router } = await typeAndPause('little j');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await user.click(screen.getByRole('option', { name: `${FIXTURES.workBook.title}, Title` }));
    expect(router.state.location.pathname).toBe(`/works/${FIXTURES.workBook.id}`);
  });

  it('searches for a title several works share as a phrase, and filters by a collection', async () => {
    const first = await typeAndPause('rab');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await first.user.click(screen.getByRole('option', { name: 'Rabbit tales, Title · 2 works' }));
    expect(new URLSearchParams(first.router.state.location.search).get('q')).toBe('"Rabbit tales"');
    first.unmount();
    const second = await typeAndPause('rab');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await second.user.click(screen.getByRole('option', { name: /, Collection · 12 works$/ }));
    expect(second.router.state.location.search).toBe(
      `?f.collection=${FIXTURES.collections.items[0]?.id ?? ''}`,
    );
  });

  it('searches for the text on Enter when no suggestion is chosen', async () => {
    const { user, router } = await typeAndPause('rab');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await user.keyboard('{Enter}');
    expect(router.state.location.search).toBe('?q=rab');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes the list when the focus leaves the box', async () => {
    const { user } = await typeAndPause('rab');
    await screen.findByRole('listbox', { name: 'Suggestions' });
    await user.tab();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('lists nothing when nothing is suggested or the API has no suggestions', async () => {
    await typeAndPause('zzz');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(headerBox()).toHaveAttribute('aria-expanded', 'false');
  });

  it('still searches on Enter against an API without GET /suggest', async () => {
    const api = new FakePublicApi().on('/suggest', () => notFound());
    const { user, router } = await typeAndPause('rab', '/about', api);
    expect(api.calls('/suggest')).toHaveLength(1);
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(router.state.location.search).toBe('?q=rab');
    });
  });

  it('keeps the scoped collection box a plain search field', async () => {
    renderSite('/collections/wpa-national-park-posters', { api: collectionApi() });
    const scoped = await screen.findByRole('search', { name: 'This collection' });
    expect(within(scoped).queryByRole('combobox')).toBeNull();
    expect(within(scoped).getByRole('searchbox')).toBeVisible();
  });
});
