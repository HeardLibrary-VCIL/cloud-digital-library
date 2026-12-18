import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakePublicApi, FIXTURES, json } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

describe('the shell', () => {
  it('has a skip link, the landmarks, the main navigation and the brand', async () => {
    renderSite('/collections');
    expect(await screen.findByRole('heading', { level: 1, name: 'Collections' })).toBeVisible();
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(skip).toHaveAttribute('href', '#main');
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main');
    expect(screen.getByRole('banner')).toBeVisible();
    expect(screen.getByRole('contentinfo')).toBeVisible();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Collections' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(nav).getByRole('link', { name: 'Search' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: /Cloud Digital Library/ })).toHaveAttribute(
      'href',
      '/',
    );
    expect(document.title).toBe('Collections · Cloud Digital Library');
    expect(await axeViolations()).toEqual([]);
  });

  it('searches from the header and shows the query there on the search page', async () => {
    const user = userEvent.setup();
    const { router, api } = renderSite('/about');
    const box = within(screen.getByRole('search', { name: 'Site' })).getByRole('combobox', {
      name: 'Search the collections',
    });
    await user.type(box, '  oz {Enter}');
    expect(router.state.location.pathname).toBe('/search');
    expect(router.state.location.search).toBe('?q=oz');
    expect(
      await screen.findByRole('heading', { level: 1, name: /results? for “oz”/ }),
    ).toBeVisible();
    expect(box).toHaveValue('oz');
    expect(api.calls('/search').at(-1)?.searchParams.get('q')).toBe('oz');
    await user.click(
      within(screen.getByRole('search', { name: 'Site' })).getByRole('button', {
        name: 'Clear search',
      }),
    );
    expect(box).toHaveValue('');
  });

  it('opens the search box with "/" where the wide one is hidden', async () => {
    const user = userEvent.setup();
    renderSite('/about');
    expect(document.getElementById('header-search')).toBeNull();
    await user.keyboard('/');
    const row = document.getElementById('header-search');
    if (row === null) throw new Error('no search row under the header');
    expect(within(row).getByRole('combobox')).toHaveFocus();
  });

  it('has no header search box on the home page, which has its own', async () => {
    renderSite('/');
    expect(await screen.findByRole('search', { name: 'Collections' })).toBeVisible();
    expect(screen.queryByRole('search', { name: 'Site' })).toBeNull();
  });

  it('switches to dark mode and remembers it', async () => {
    const user = userEvent.setup();
    renderSite('/about');
    const toggle = screen.getByRole('button', { name: 'Dark mode' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(document.documentElement).toHaveClass('dark');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem('cdl.color-mode')).toBe('dark');
    await user.click(toggle);
    expect(document.documentElement).not.toHaveClass('dark');
  });

  it('opens the phone menu with the destinations', async () => {
    const user = userEvent.setup();
    const { router } = renderSite('/about');
    await user.click(screen.getByRole('button', { name: 'Menu' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cloud Digital Library' });
    const nav = within(dialog).getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Home', 'Search', 'Collections', 'About']);
    expect(await axeViolations()).toEqual([]);
    await user.click(within(nav).getByRole('link', { name: 'Collections' }));
    expect(router.state.location.pathname).toBe('/collections');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('moves focus to the new page after a navigation', async () => {
    const user = userEvent.setup();
    renderSite('/about');
    await user.click(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
        name: 'Collections',
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole('main')).toHaveFocus();
    });
  });

  it('shows the deployment’s name, tagline and footer from theme.json and site.json', async () => {
    renderSite('/about', {
      theme: { name: 'Museum of Western Art', logo: '/brand/logo.svg' },
      site: {
        tagline: 'Paintings and photographs',
        description: 'Art of the American West.',
        footer: {
          groups: [
            {
              heading: 'Visit',
              links: [
                { label: 'Plan a visit', href: 'https://museum.example.org/visit' },
                { label: 'Write to us', href: 'mailto:info@museum.example.org' },
                { label: 'Our story', href: '/about' },
              ],
            },
          ],
          legal: [{ label: 'Privacy', href: 'https://museum.example.org/privacy' }],
          note: 'Images © the museum.',
        },
      },
    });
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Museum of Western Art')).toBeVisible();
    expect(within(header).getByText('Paintings and photographs')).toBeVisible();
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText('Art of the American West.')).toBeVisible();
    expect(within(footer).getByText('Images © the museum.')).toBeVisible();
    const visit = within(footer).getByRole('navigation', { name: 'Visit' });
    expect(within(visit).getByRole('link', { name: 'Plan a visit' })).toHaveAttribute(
      'href',
      'https://museum.example.org/visit',
    );
    expect(within(visit).getByRole('link', { name: 'Write to us' })).toHaveAttribute(
      'href',
      'mailto:info@museum.example.org',
    );
    expect(within(visit).getByRole('link', { name: 'Our story' })).toHaveAttribute(
      'href',
      '/about',
    );
    expect(within(footer).getByRole('link', { name: 'Privacy' })).toBeVisible();
    expect(within(footer).getByText(/© \d{4} Museum of Western Art/)).toBeVisible();
    expect(document.title).toBe('About Museum of Western Art · Museum of Western Art');
    expect(await axeViolations()).toEqual([]);
  });

  it('defaults the footer to Explore and About', () => {
    renderSite('/about');
    const footer = screen.getByRole('contentinfo');
    expect(
      within(footer)
        .getAllByRole('navigation')
        .map((nav) => nav.getAttribute('aria-label')),
    ).toEqual(['Explore', 'About']);
  });
});

describe('Back from a work page reached from a search (2026-10-29)', () => {
  const book = FIXTURES.workBook;
  const hit = FIXTURES.searchOz.items[0];
  if (hit === undefined) throw new Error('fixtures: a search hit needed');
  const pages = ['0190a000-0000-7000-8000-00000000c001', '0190a000-0000-7000-8000-00000000c002'];
  /** `q=rat` finds the rabbit book, by two of its pages. */
  const ratApi = () =>
    new FakePublicApi().on('/search', (url) =>
      url.searchParams.get('q') === 'rat'
        ? json({
            ...FIXTURES.searchOz,
            items: [
              {
                ...hit,
                id: book.id,
                title: book.title,
                match: {
                  keyword: null,
                  image: 1,
                  imageFileSetId: pages[0],
                  images: [
                    { fileSetId: pages[0], similarity: 0.3, page: 2 },
                    { fileSetId: pages[1], similarity: 0.25, page: 6 },
                  ],
                  imageCount: 2,
                },
              },
            ],
            contentSearch: 'on',
          })
        : json(FIXTURES.search),
    );
  const headerBox = () =>
    within(screen.getByRole('search', { name: 'Site' })).getByRole('combobox', {
      name: 'Search the collections',
    });
  /** Longer than the search box's typing pause, after which it suggests headings. */
  const pastTypingPause = () => act(() => new Promise((resolve) => setTimeout(resolve, 600)));

  type Arrival = 'submitted' | 'typed, paused, submitted' | 'opened';
  const ARRIVALS: Arrival[] = ['submitted', 'typed, paused, submitted', 'opened'];
  async function searchRat(arrival: Arrival) {
    const user = userEvent.setup();
    const site = renderSite(arrival === 'opened' ? '/search?q=rat' : '/search', { api: ratApi() });
    if (arrival === 'submitted') await user.type(headerBox(), 'rat{Enter}');
    if (arrival === 'typed, paused, submitted') {
      // The pause asks for suggestions and leaves the URL alone; Enter searches.
      await user.type(headerBox(), 'rat');
      await pastTypingPause();
      expect(site.router.state.location.search).toBe('');
      await user.type(headerBox(), '{Enter}');
    }
    await waitFor(() => {
      expect(site.router.state.location.search).toBe('?q=rat');
    });
    await screen.findByText('2 matching pages');
    return { ...site, user };
  }

  async function backKeepsTheSearch(site: Awaited<ReturnType<typeof searchRat>>) {
    await waitFor(() => {
      expect(site.router.state.location.pathname).toBe(`/works/${book.id}`);
    });
    expect(headerBox()).toHaveValue('');
    await act(() => site.router.navigate(-1));
    await pastTypingPause();
    expect(site.router.state.location.pathname).toBe('/search');
    expect(site.router.state.location.search).toBe('?q=rat');
    expect(headerBox()).toHaveValue('rat');
  }

  // The query typed or submitted in the header used to come back empty (2026-10-29, while the
  // box searched as you type): Back must show it again.
  it.each<Arrival>(ARRIVALS)('keeps the query after a result click (%s)', async (arrival) => {
    const site = await searchRat(arrival);
    await site.user.click(screen.getByRole('link', { name: /Little Jack Rabbit/ }));
    await backKeepsTheSearch(site);
  });

  it.each<Arrival>(ARRIVALS)(
    'keeps the query after a page thumbnail click (%s)',
    async (arrival) => {
      const site = await searchRat(arrival);
      const thumbnails = screen.getByRole('list', { name: '2 matching pages' });
      await site.user.click(within(thumbnails).getByRole('link', { name: 'Page 6' }));
      expect(site.router.state.location.search).toBe('?page=6');
      await backKeepsTheSearch(site);
    },
  );
});
