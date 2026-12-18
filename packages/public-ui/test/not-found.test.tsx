import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations, renderSite } from './render.js';

const robots = () => document.head.querySelector('meta[name="robots"]')?.getAttribute('content');

describe('not found', () => {
  it('answers an unknown address with the 404 page, kept out of search indexes', async () => {
    const { unmount } = renderSite('/no/such/page', {
      site: {
        notFound: {
          fileSetId: '01a12249-063c-7ab0-b24e-83c194755fb0',
          caption: 'Plate: the house in the cyclone.',
        },
      },
    });
    expect(
      screen.getByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
    expect(document.title).toBe('Page not found · Cloud Digital Library');
    expect(robots()).toBe('noindex');
    expect(screen.getByText('Plate: the house in the cyclone.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'All collections' })).toHaveAttribute(
      'href',
      '/collections',
    );
    expect(await axeViolations()).toEqual([]);
    unmount();
    expect(robots()).toBeUndefined();
  });

  it('searches from the 404 page', async () => {
    const user = userEvent.setup();
    const { router } = renderSite('/nope');
    const box = within(screen.getByRole('search', { name: 'Search instead' }));
    await user.type(box.getByRole('combobox', { name: 'Search the collections' }), 'yellowstone');
    await user.click(box.getByRole('button', { name: 'Search' }));
    expect(router.state.location.search).toBe('?q=yellowstone');
  });

  it('shows it for a work the API does not have (or that is not public)', async () => {
    renderSite('/works/0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
    expect(robots()).toBe('noindex');
  });

  it('shows it for a collection slug that is not in the list', async () => {
    renderSite('/collections/no-such-collection');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
  });
});
