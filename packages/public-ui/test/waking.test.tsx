import type { QueryClient } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { retryDelay, shouldRetry } from '../src/api/queries.js';
import { FIXTURES, json, problem, resuming } from './fake-api.js';
import { FakePublicApi } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

/** The real retry policy, with the waits shortened to `delay` ms. */
const retrying = (delay: number) => ({
  queryClient: (client: QueryClient) => {
    client.setDefaultOptions({
      queries: {
        ...client.getDefaultOptions().queries,
        retry: shouldRetry,
        retryDelay: () => delay,
      },
    });
  },
});

describe('waking up (the database resuming)', () => {
  it('says the library is waking up, then shows the page once the API answers', async () => {
    let calls = 0;
    const api = new FakePublicApi().on('/collections', () => {
      calls += 1;
      return calls <= 2 ? resuming() : json(FIXTURES.collections);
    });
    renderSite('/collections', { api, ...retrying(150) });
    const status = await screen.findByRole('status');
    expect(within(status).getByRole('heading', { name: 'The library is waking up' })).toBeVisible();
    expect(screen.getByText('Retrying in 15 s')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
    expect(await screen.findByRole('link', { name: /Colorado in Photochrom/ })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'The library is waking up' })).toBeNull();
    expect(calls).toBe(3);
  });

  it('tries again at once with "Try now"', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const api = new FakePublicApi().on('/collections', () => {
      calls += 1;
      return calls === 1 ? resuming() : json(FIXTURES.collections);
    });
    renderSite('/collections', { api, ...retrying(60_000) });
    await user.click(await screen.findByRole('button', { name: 'Try now' }));
    expect(await screen.findByRole('link', { name: /Colorado in Photochrom/ })).toBeVisible();
    expect(calls).toBe(2);
  });

  it('says it is taking longer once the automatic attempts run out', async () => {
    renderSite('/collections', { api: new FakePublicApi().on('/collections', resuming) });
    expect(
      await screen.findByText('It is taking longer than usual to start. Try again in a moment.'),
    ).toBeVisible();
    expect(screen.queryByText(/Retrying/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try now' })).toBeVisible();
  });

  it('shows other failures as a problem with "Try again"', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const api = new FakePublicApi().on('/collections', () => {
      calls += 1;
      return calls === 1 ? problem(500, 'internal', 'Internal error') : json(FIXTURES.collections);
    });
    renderSite('/collections', { api });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The library could not answer just now.');
    expect(await axeViolations()).toEqual([]);
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /Colorado in Photochrom/ })).toBeVisible();
  });
});

describe('the retry policy', () => {
  it('retries 503s after Retry-After for about three minutes, and never other API errors', async () => {
    const { ApiError } = await import('../src/api/client.js');
    const waking = new ApiError(503, undefined, 15);
    expect(shouldRetry(11, waking)).toBe(true);
    expect(shouldRetry(12, waking)).toBe(false);
    expect(retryDelay(1, waking)).toBe(15_000);
    expect(shouldRetry(0, new ApiError(404, undefined))).toBe(false);
    expect(shouldRetry(0, new ApiError(500, undefined))).toBe(false);
    expect(shouldRetry(2, new TypeError('Failed to fetch'))).toBe(true);
    expect(shouldRetry(3, new TypeError('Failed to fetch'))).toBe(false);
    expect(retryDelay(2, new TypeError('Failed to fetch'))).toBe(4000);
  });
});
