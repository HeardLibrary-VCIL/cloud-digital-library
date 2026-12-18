import type { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import axe from 'axe-core';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { createPublicClient } from '../src/api/client.js';
import { createQueryClient, Providers, ROUTES } from '../src/app/App.js';
import { siteOf, type SiteFile } from '../src/config/site.js';
import { brandOf, type Theme } from '../src/theme/theme.js';
import { CONFIG, FakePublicApi } from './fake-api.js';

export interface RenderOptions {
  readonly api?: FakePublicApi;
  readonly site?: SiteFile;
  readonly theme?: Theme;
  /** Adjusts the query client (tests that exercise retries turn them back on). */
  readonly queryClient?: (client: QueryClient) => void;
}

/** Renders the whole site at `path` against a fake Public API. */
export function renderSite(path: string, options: RenderOptions = {}) {
  const api = options.api ?? new FakePublicApi();
  const client = createPublicClient({
    baseUrl: CONFIG.apiBaseUrl,
    fetch: (request) => api.fetch(request),
  });
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { ...queryClient.getDefaultOptions().queries, retry: false },
  });
  options.queryClient?.(queryClient);
  const router = createMemoryRouter(ROUTES, { initialEntries: [path] });
  const result = render(
    <Providers
      services={{ config: CONFIG, site: siteOf(options.site), brand: brandOf(options.theme) }}
      api={client}
      queryClient={queryClient}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
  return { ...result, api, router, queryClient };
}

/** axe-core violations (WCAG 2.2 A/AA) in `container`; colour contrast needs a real browser. */
export async function axeViolations(container: Element = document.body): Promise<string[]> {
  const results = await axe.run(container, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return results.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  );
}
