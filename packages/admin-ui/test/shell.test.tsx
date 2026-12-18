import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallbackPage, SignedOutPage } from '../src/app/auth-pages.js';
import { ServicesContext } from '../src/app/context.js';
import type { Session } from '../src/auth/session.js';
import { CONFIG } from './config.js';
import { batch, collection, FakeAdminApi, fileSet, IDS, work } from './fake-api.js';
import { axeViolations, fakeSession, renderApp } from './render.js';

afterEach(() => {
  document.documentElement.classList.remove('dark');
  window.localStorage.clear();
});

function seededApi() {
  const api = new FakeAdminApi();
  api.addWork(
    work({
      id: IDS.w1,
      accessionNumber: 'PHC-0007',
      title: 'Marshall Pass, Colorado',
      visibility: 'public',
      published: true,
      updatedAt: '2026-10-09T14:04:00.000Z',
    }),
  );
  api.addWork(
    work({
      id: IDS.w2,
      accessionNumber: 'WPA-0007',
      title: 'Don’t kill our wild life',
      updatedAt: '2026-10-09T13:49:00.000Z',
    }),
  );
  api.fileSets.set(IDS.w1, [fileSet({ id: IDS.f1 })]);
  api.addCollection(collection({ id: IDS.c1, title: 'Peaks of the West', published: false }));
  api.batches.set(IDS.b1, {
    ...batch({ id: IDS.b1, label: 'Live demo: more Colorado photochroms', status: 'invalid' }),
    rowCount: 4,
    errorCount: 1,
  });
  return api;
}

describe('home dashboard', () => {
  it('shows counts, what needs attention, recent edits and collections', async () => {
    const { container } = renderApp('/', seededApi());
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: /Good (morning|afternoon|evening), ed/,
      }),
    );
    const counts = screen.getByRole('region', { name: 'Counts' });
    await within(counts).findByText('2');
    expect(within(counts).getByText('1 public · 1 private')).toBeInTheDocument();

    const attention = screen.getByRole('region', { name: 'Needs attention' });
    expect(within(attention).getByText('Live demo: more Colorado photochroms')).toBeInTheDocument();
    expect(within(attention).getByText(/1 row of 4 with errors/)).toBeInTheDocument();
    expect(
      within(attention).getByRole('link', { name: 'Review Live demo: more Colorado photochroms' }),
    ).toHaveAttribute('href', `/batches/${IDS.b1}`);
    expect(within(attention).getByRole('link', { name: 'Open Peaks of the West' })).toHaveAttribute(
      'href',
      `/collections/${IDS.c1}`,
    );

    const recent = screen.getByRole('region', { name: 'Recently edited' });
    const links = within(recent).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual([
      'All works',
      'Marshall Pass, Colorado',
      'Don’t kill our wild life',
    ]);
    expect(recent.querySelector('img')).toHaveAttribute(
      'src',
      `/iiif/3/${IDS.f1}/full/!120,120/0/default.jpg`,
    );
    expect(screen.getByRole('link', { name: 'Create work' })).toHaveAttribute('href', '/works/new');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('hides create actions from viewers and says when nothing needs attention', async () => {
    renderApp('/', new FakeAdminApi().as('viewer'));
    expect(await screen.findByText('Nothing needs attention')).toBeInTheDocument();
    expect(screen.getByText('No works yet')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create work' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Export metadata' })).toBeInTheDocument();
  });

  it('explains a failed summary and retries it', async () => {
    const api = new FakeAdminApi();
    api.overrides.set('GET /dashboard', () => new Response('{}', { status: 500 }));
    renderApp('/', api);
    expect(await screen.findByText('The summary could not be loaded')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Nothing needs attention')).toBeInTheDocument();
  });
});

describe('app shell', () => {
  it('has the sidebar navigation, breadcrumbs and the current section marked', async () => {
    const { container } = renderApp(`/works/${IDS.w1}`, seededApi());
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    for (const name of ['Home', 'Works', 'Collections', 'Batches', 'Exports', 'Imports']) {
      expect(within(nav).getByRole('link', { name: new RegExp(`^${name}`) })).toBeInTheDocument();
    }
    expect(within(nav).getByRole('link', { name: /^Works/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumbs' });
    expect(within(crumbs).getByRole('link', { name: 'Works' })).toHaveAttribute('href', '/works');
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument();
    // Counts from the summary appear next to Works and Collections; batches flag attention.
    expect(await within(nav).findByText('(needs attention)')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('searches works from the sidebar', async () => {
    const { router } = renderApp('/', seededApi());
    await userEvent.type(
      await screen.findByRole('searchbox', { name: 'Search all works' }),
      'pass{Enter}',
    );
    expect(router.state.location.pathname).toBe('/works');
    expect(router.state.location.search).toBe('?q=pass');
  });

  it('switches to dark mode and remembers it', async () => {
    renderApp('/', seededApi());
    const toggle = await screen.findByRole('button', { name: 'Dark mode' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(document.documentElement).toHaveClass('dark');
    expect(window.localStorage.getItem('cdl.color-mode')).toBe('dark');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(toggle);
    expect(document.documentElement).not.toHaveClass('dark');
  });

  it('signs out from the account menu, which shows the role', async () => {
    const { session } = renderApp('/', seededApi());
    await userEvent.click(await screen.findByRole('button', { name: 'Account: ed' }));
    expect(await screen.findByText('Editor · dev-test stage')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(session.signOut).toHaveBeenCalled();
  });

  it('shows the deployment’s brand', async () => {
    renderApp('/', seededApi(), {
      brand: {
        name: 'CU Boulder Libraries',
        shortName: 'CU',
        logo: undefined,
        signInImage: undefined,
        signInCaption: undefined,
      },
    });
    await screen.findByRole('navigation', { name: 'Main' });
    const home = screen.getByRole('link', { name: /CU Boulder Libraries/ });
    expect(home).toHaveTextContent('CU');
    expect(home).toHaveTextContent('Staff workspace · dev-test');
    await waitFor(() => {
      expect(document.title).toBe('CU Boulder Libraries – Staff');
    });
  });

  it('shows a page-not-found state with a way back', async () => {
    renderApp('/nowhere', seededApi());
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to works' })).toHaveAttribute('href', '/works');
  });

  it('shows notices as toasts', async () => {
    renderApp('/works/new', new FakeAdminApi());
    await userEvent.type(await screen.findByLabelText(/^Accession number/), 'COU-NEW-1');
    await userEvent.type(screen.getByLabelText(/^Title/), 'A new work');
    await userEvent.click(screen.getByRole('button', { name: 'Create work' }));
    const toast = await screen.findByText('Created COU-NEW-1.');
    expect(toast.closest('[data-sonner-toast]')).toHaveAttribute('data-type', 'success');
  });
});

describe('sign-in pages', () => {
  function renderAuth(element: ReactNode) {
    const session = fakeSession();
    const completeSignIn = vi.fn(() => Promise.reject(new Error('The sign-in link expired.')));
    const services = {
      config: CONFIG,
      session: { ...session, completeSignIn } as unknown as Session,
    };
    const result = render(
      <ServicesContext.Provider value={services}>
        <MemoryRouter>{element}</MemoryRouter>
      </ServicesContext.Provider>,
    );
    return { ...result, session };
  }

  it('signed out: explains and offers Sign in', async () => {
    const { container, session } = renderAuth(<SignedOutPage />);
    expect(screen.getByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(session.signIn).toHaveBeenCalledWith('/');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('failed callback: says why and offers Sign in again', async () => {
    const { session } = renderAuth(<CallbackPage />);
    expect(await screen.findByText('The sign-in link expired.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sign-in did not complete' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(session.signIn).toHaveBeenCalledWith('/');
  });
});
