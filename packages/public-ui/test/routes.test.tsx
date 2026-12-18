import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FIXTURES } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

/**
 * Every route renders its one `<h1>` and passes axe. Add a row for a new route or state; slices
 * P1–P3 replace the placeholder pages and keep their rows here.
 */
const ROUTES: readonly (readonly [string, string | RegExp])[] = [
  ['/', 'Cloud Digital Library'],
  ['/search', 'All works'],
  ['/search?view=list&sort=title', 'All works'],
  ['/search?q=oz', /results? for “oz”/],
  ['/search?q=zzzz', 'No results for “zzzz”'],
  ['/search?f.subject=Mountains&f.year=1890-1899', 'All works'],
  [`/works/${FIXTURES.workImage.id}`, FIXTURES.workImage.title],
  [`/works/${FIXTURES.workBook.id}`, FIXTURES.workBook.title],
  ['/collections', 'Collections'],
  ['/collections/colorado-photochroms', 'Colorado in Photochrom, 1898-1905'],
  [
    '/collections/wpa-national-park-posters?q=park&f.genre=Screen+prints&view=list',
    'National Park Posters of the WPA Era',
  ],
  ['/collections/no-such-collection', 'We’re not in Kansas anymore'],
  ['/about', 'About Cloud Digital Library'],
  ['/missing', 'We’re not in Kansas anymore'],
];

describe('every route', () => {
  it.each(ROUTES)('%s renders its heading and passes axe', async (path, heading) => {
    const { queryClient } = renderSite(path);
    // Check the finished page: every query answered.
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeVisible();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(await axeViolations()).toEqual([]);
  });
});
