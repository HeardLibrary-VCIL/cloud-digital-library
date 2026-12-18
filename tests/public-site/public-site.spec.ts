import {
  BOULDER,
  expect,
  expectAccessible,
  expectPlays,
  FILM,
  OZ,
  RECORDING,
  settled,
  test,
} from './support.js';

test.describe('home', () => {
  test('shows the hero, featured collections and ways to browse', async ({ page }) => {
    await page.goto('/');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Explore our digital collections' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /Colorado in Photochrom/ }).first()).toBeVisible();
    await expect(page).toHaveTitle(/Cloud Digital Library/);
    await expectAccessible(page, 'home');
  });

  test('searches from the hero search box', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('main').getByRole('combobox').first();
    await box.fill('colorado');
    await box.press('Enter');
    await expect(page).toHaveURL(/\/search\?q=colorado/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('suggests headings while typing and applies the one chosen (S4)', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('main').getByRole('combobox').first();
    await box.pressSequentially('mount', { delay: 30 });
    const list = page.getByRole('listbox', { name: 'Suggestions' });
    await expect(list.getByRole('option').first()).toBeVisible();
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await expectAccessible(page, 'home with suggestions');
    await box.press('ArrowDown');
    await expect(list.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
    await box.press('Enter');
    // A heading opens a filtered search or, for a title, its work.
    await expect(page).toHaveURL(/\/search\?f\.(collection|subject|name|genre)=|\/works\//);
  });
});

test.describe('search', () => {
  test('narrows with facets and chips, and keeps its state in the URL', async ({ page }) => {
    await page.goto('/search?q=colorado');
    const filters = page.getByRole('complementary', { name: 'Filters' });
    const collection = filters.getByRole('checkbox', { name: /^Colorado in Photochrom/ });
    await collection.click();
    await expect(page).toHaveURL(/f\.collection=/);
    const chips = page.getByRole('list', { name: 'Active filters' });
    await expect(chips.getByRole('button', { name: /Remove filter Collection/ })).toBeVisible();
    await filters.getByRole('checkbox', { name: /^1890s/ }).click();
    await expect(page).toHaveURL(/f\.year=1890-1899/);
    await expect(page.getByText(/^8 (works|results)/).first()).toBeVisible();
    await expectAccessible(page, 'search with filters');

    // The URL alone restores the same answer.
    const url = page.url();
    await page.goto('about:blank');
    await page.goto(url);
    await expect(filters.getByRole('checkbox', { name: /^1890s/ })).toBeChecked();

    await chips.getByRole('button', { name: /Remove filter Decade/ }).click();
    await expect(page).not.toHaveURL(/f\.year=/);
  });

  test('browses everything as a list sorted by title', async ({ page }) => {
    await page.goto('/search?sort=title&view=list');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: /Wizard of Oz/i }).first()).toBeVisible();
    await expectAccessible(page, 'browse list');
  });
});

test.describe('work page', () => {
  test('shows a single image with its record, rights and actions', async ({ page }) => {
    await page.goto(`/works/${BOULDER}`);
    await expect(page.getByRole('heading', { level: 1, name: /Boulder/ })).toBeVisible();
    await expect(page.getByRole('application', { name: /Zoomable image/ })).toBeVisible();
    await expect(page.getByText('No Copyright - United States').first()).toBeVisible();
    // OpenSeadragon draws tiles from the IIIF host: wait for its canvas.
    await expect(page.locator('.openseadragon-canvas canvas').first()).toBeVisible();
    const actions = page.getByRole('group', { name: 'Actions' });
    await actions.getByRole('button', { name: 'Cite' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/Boulder, Colorado/).first()).toBeVisible();
    await settled(dialog);
    await expectAccessible(page, 'work: cite dialog');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await actions.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expectAccessible(page, 'work: single image');
  });

  test('reads a book page by page from the keyboard, with ?page=', async ({ page }) => {
    await page.goto(`/works/${OZ}?page=3`);
    await expect(page.getByRole('heading', { level: 1, name: /Wizard of Oz/i })).toBeVisible();
    const stage = page.getByRole('application', { name: /Zoomable image/ });
    await expect(stage).toBeVisible();
    await stage.focus();
    await page.keyboard.press('PageDown');
    await expect(page).toHaveURL(/page=4/);
    await page.keyboard.press('Home');
    await expect(page).not.toHaveURL(/page=[2-9]/);
    await expect(page.getByRole('navigation', { name: 'Pages' })).toBeVisible();
    await expectAccessible(page, 'work: book');
  });
});

// `@av` also runs in WebKit, which plays HLS itself (PUBLIC_SITE_WEBKIT=1, playwright.config.ts).
test.describe('video and audio @av', () => {
  test('plays a film from its poster, without the zoom tools', async ({ page }) => {
    await page.goto(`/works/${FILM}`);
    await expect(page.getByRole('heading', { level: 1, name: /TR speaking/ })).toBeVisible();
    const player = page.getByRole('region', { name: /^Player: / });
    await expect(player.getByLabel(/^Video: /)).toHaveAttribute('poster', /\/iiif\/3\//);
    await expect(page.getByRole('button', { name: 'Zoom in' })).toHaveCount(0);
    await expectPlays(page);
    await expectAccessible(page, 'work: film');
  });

  test('plays through hls.js where the browser has no HLS of its own', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Media Source Extensions in Chrome');
    // Chrome (like Safari) now plays HLS itself; without it, as in Firefox, hls.js takes over.
    await page.addInitScript(`(() => {
      const own = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type) {
        return /mpegurl/i.test(type) ? '' : own.call(this, type);
      };
    })()`);
    const scripts: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(request.url());
    });
    await page.goto(`/works/${FILM}`);
    await expectPlays(page);
    expect(scripts.some((url) => url.includes('hls.light'))).toBe(true);
    await expect
      .poll(() => page.evaluate(`document.querySelector('[data-testid="media-player"]').src`))
      .toMatch(/^blob:/);
  });

  // Until the demo's recordings are transcribed (video demo S4), the search answer is stubbed
  // with a moment; the work page, its manifest and its stream are the stage's own.
  for (const player of ['the browser', 'hls.js'] as const) {
    test(`opens a recording at a transcript moment from search, through ${player}`, async ({
      page,
      browserName,
    }) => {
      if (player === 'hls.js') {
        test.skip(browserName !== 'chromium', 'Media Source Extensions in Chrome');
        await page.addInitScript(`(() => {
          const own = HTMLMediaElement.prototype.canPlayType;
          HTMLMediaElement.prototype.canPlayType = function (type) {
            return /mpegurl/i.test(type) ? '' : own.call(this, type);
          };
        })()`);
      }
      const { apiBaseUrl } = (await (await page.request.get('/config.json')).json()) as {
        apiBaseUrl: string;
      };
      const text = 'I believe in the right of the people to rule.';
      await page.route(
        (url) => url.href.startsWith(`${apiBaseUrl}/search?`),
        (route) =>
          route.fulfill({
            json: {
              total: 1,
              sort: 'relevance',
              items: [
                {
                  id: RECORDING,
                  accessionNumber: 'MED-0002',
                  title: 'The right of the people to rule',
                  workType: 'audio',
                  behavior: null,
                  yearStart: 1912,
                  yearEnd: 1912,
                  representativeFileSetId: null,
                  collections: [],
                  creators: ['Roosevelt, Theodore, 1858-1919'],
                  genres: ['Speeches'],
                  snippet: null,
                  score: 0.016,
                  match: {
                    keyword: null,
                    image: null,
                    imageFileSetId: null,
                    images: [],
                    imageCount: 0,
                    transcript: 1,
                    moments: [
                      {
                        fileSetId: RECORDING,
                        page: 1,
                        startMs: 75_400,
                        endMs: 131_000,
                        text,
                        highlights: [{ start: 30, end: 36 }],
                        via: ['keyword'],
                      },
                    ],
                    momentCount: 1,
                  },
                },
              ],
              facets: { subject: [], name: [], genre: [], language: [], collection: [], year: [] },
              nextCursor: null,
              contentSearch: 'on',
            },
          }),
      );
      await page.goto('/search?q=people%20to%20rule&view=list');
      await expect(page.getByText('Matched in transcript (machine)')).toBeVisible();
      await expect(page.locator('blockquote mark')).toHaveText('people');
      await page.getByRole('link', { name: 'Play from 1:15' }).click();
      await expect(page).toHaveURL(new RegExp(`/works/${RECORDING}\\?t=75$`));
      // String expressions: the root tsconfig has no DOM types.
      const audio = `document.querySelector('[data-testid="media-player"]')`;
      await expect(page.getByLabel(/^Audio: /)).toBeVisible();
      await expect.poll(() => page.evaluate(`${audio}.readyState`)).toBeGreaterThanOrEqual(1);
      await expect.poll(() => page.evaluate(`${audio}.currentTime`)).toBeGreaterThanOrEqual(74.5);
      expect(await page.evaluate(`${audio}.currentTime`)).toBeLessThanOrEqual(76);
    });
  }

  test('plays a recording with its caption track', async ({ page }) => {
    await page.goto(`/works/${RECORDING}`);
    await expect(
      page.getByRole('heading', { level: 1, name: /right of the people to rule/i }),
    ).toBeVisible();
    const audio = page.getByLabel(/^Audio: /);
    await expect(audio.locator('track[kind="captions"][srclang="en"]')).toHaveCount(1);
    await expectPlays(page);
    // The caption file loads across origins (CORS, media-src) and has cues.
    const track = `document.querySelector('[data-testid="media-player"]').textTracks[0]`;
    await page.evaluate(`${track}.mode = 'showing'`);
    await expect.poll(() => page.evaluate(`${track}.cues?.length ?? 0`)).toBeGreaterThan(3);
    const actions = page.getByRole('group', { name: 'Actions' });
    await actions.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByRole('menuitem', { name: /Captions \(English\)/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expectAccessible(page, 'work: recording');
  });
});

test.describe('collections', () => {
  test('lists the collections and opens one by its slug', async ({ page }) => {
    await page.goto('/collections');
    await expect(page.getByRole('heading', { level: 1, name: 'Collections' })).toBeVisible();
    await expectAccessible(page, 'collections');
    await page
      .getByRole('link', { name: /National Park Posters/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/collections\/[a-z0-9-]+$/);
    await expect(
      page.getByRole('heading', { level: 1, name: /National Park Posters/ }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /Yellowstone/ }).first()).toBeVisible();
    await expectAccessible(page, 'collection');
  });
});

test.describe('not found', () => {
  test('a missing page says so and asks not to be indexed', async ({ page }) => {
    await page.goto('/no/such/page');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Kansas/);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    await expectAccessible(page, 'not found');
  });

  test('a missing work says so too', async ({ page }) => {
    await page.goto('/works/01a12249-0000-7000-8000-000000000000');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Kansas/);
  });
});

test.describe('keyboard', () => {
  test('skips to the content and focuses search with /', async ({ page }) => {
    await page.goto('/about');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: /Skip to/ });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main')).toBeFocused();
    await page.keyboard.press('/');
    await expect(page.getByRole('banner').getByRole('combobox')).toBeFocused();
  });
});

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('filters in a sheet and the menu', async ({ page }) => {
    await page.goto('/search?q=poster');
    await page.getByRole('button', { name: /^Filters/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    await settled(sheet);
    await expectAccessible(page, 'phone: filter sheet');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Menu' }).click();
    await expect(page.getByRole('dialog').getByRole('link', { name: 'Collections' })).toBeVisible();
  });

  test('reads a book', async ({ page }) => {
    await page.goto(`/works/${OZ}`);
    await expect(page.getByRole('application', { name: /Zoomable image/ })).toBeVisible();
    await page
      .getByRole('button', { name: /Next page/ })
      .first()
      .click();
    await expect(page).toHaveURL(/page=2/);
    await expectAccessible(page, 'phone: work');
  });
});

test.describe('dark mode', () => {
  test.use({ colorScheme: 'dark' });

  test('follows the system, then the toggle', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expectAccessible(page, 'home, dark');
    await page.getByRole('button', { name: 'Dark mode' }).click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
  });
});

test.describe('hosting', () => {
  test('sends the CSP and caching of the PublicSite stack, and serves robots.txt', async ({
    request,
    baseURL,
  }) => {
    const page = await request.get('/search');
    expect(page.status()).toBe(200);
    const csp = page.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.headers()['cache-control']).toBe('no-cache');
    const html = await page.text();
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    expect(asset).toBeDefined();
    const script = await request.get(asset ?? '');
    expect(script.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
    const robots = await request.get('/robots.txt');
    expect(await robots.text()).toContain('User-agent: *');
    const config = (await (await request.get('/config.json')).json()) as { apiBaseUrl: string };
    expect(csp).toContain(`connect-src 'self' ${new URL(config.apiBaseUrl).origin}`);
    const missing = await request.get('/no-such-file.txt');
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toContain('<div id="root">');
    expect(baseURL).toBeDefined();
  });
});
