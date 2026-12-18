import { render } from '@testing-library/react';
import axe from 'axe-core';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { vi } from 'vitest';
import { createAdminClient } from '../src/api/client.js';
import { createQueryClient, Providers, ROUTES } from '../src/app/App.js';
import type { AppServices } from '../src/app/context.js';
import type { Session } from '../src/auth/session.js';
import { CONFIG } from './config.js';
import { FakeAdminApi } from './fake-api.js';

/** A signed-in session stand-in: the pages only ask it for tokens and to sign out. */
export function fakeSession() {
  return {
    getAccessToken: vi.fn(() => Promise.resolve('test-token')),
    signIn: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
    forget: vi.fn(),
  };
}

/** Renders the whole app at `path` against a fake Admin API (and optional fake services). */
export function renderApp(
  path: string,
  api = new FakeAdminApi(),
  services: Pick<AppServices, 'uploader' | 'openUrl' | 'brand'> = {},
) {
  const session = fakeSession();
  const client = createAdminClient({
    getToken: () => session.getAccessToken(),
    onUnauthorized: () => undefined,
    origin: 'http://localhost:3000',
    fetch: (request) => api.fetch(request),
  });
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  const router = createMemoryRouter(ROUTES, { initialEntries: [path] });
  const result = render(
    <Providers
      services={{ config: CONFIG, session: session as unknown as Session, ...services }}
      api={client}
      queryClient={queryClient}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
  return { ...result, api, router, session };
}

/** axe-core violations (WCAG 2.2 A/AA) in `container`; colour contrast needs a real browser. */
export async function axeViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return results.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  );
}
