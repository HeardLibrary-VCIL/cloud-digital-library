import { AxeBuilder } from '@axe-core/playwright';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { SITE_STAGE } from './env.js';

/**
 * The seeded works the tests open, per stage (docs/demo/DEMO-GUIDE.md): Oz and Boulder from
 * `npm run demo -- seed`, the film and the recording from `npm run demo -- media` (demo/media/).
 */
const WORKS = {
  demo: {
    oz: '01a12249-05fb-75d9-8b99-56073a963587',
    boulder: '01a12249-05f5-7cc7-b251-57498c1ac822',
    film: '01a12cc7-aeeb-7354-8d56-537ad5bfd343',
    recording: '01a12cc7-aef1-79f0-9de8-87dbadecf9c4',
  },
  share: {
    oz: '01a130f0-b846-743e-8dc0-0f05bbe43d03',
    boulder: '01a130f0-b840-7a65-ba5b-339ade6e2ee4',
    film: '01a130f2-3d12-7378-820c-0b8b3311c45f',
    recording: '01a130f2-3d12-7d0f-8ef8-bd228f789dff',
  },
} as const;
const works = WORKS[SITE_STAGE];
export const OZ = works.oz;
export const BOULDER = works.boulder;
export const FILM = works.film;
export const RECORDING = works.recording;

/**
 * The tests' `page`: it records Content-Security-Policy violations (console reports, with the
 * `securitypolicyviolation` event's source) and uncaught errors, and every test ends by expecting
 * none. Other console errors are allowed: a 404 from the API or a 503 while the database wakes
 * is logged by the browser and handled by the site.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const problems: string[] = [];
    // The browser's own console report names no source; this one does.
    await page.addInitScript(`document.addEventListener('securitypolicyviolation', (e) => {
      console.error('CSP violation: ' + e.violatedDirective + ' blocked ' + (e.blockedURI || 'inline') +
        ' at ' + e.sourceFile + ':' + e.lineNumber);
    });`);
    page.on('console', (message) => {
      if (/Content.Security.Policy|CSP violation/i.test(message.text()))
        problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await use(page);
    expect(problems, 'CSP violations and page errors').toEqual([]);
  },
});

export { expect };

/** axe in the real browser: WCAG 2.2 A and AA. */
export async function expectAccessible(page: Page, screen: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    results.violations.map(
      (v) =>
        `${v.id} (${v.impact ?? ''}): ${v.help} — ${v.nodes.map((n) => `${n.target.join(' ')} ${n.any[0]?.message ?? ''}`).join(', ')}`,
    ),
    `axe on ${screen}`,
  ).toEqual([]);
}

/**
 * Waits for a popup (sheet, dialog) to finish opening, so axe sees its final colours rather than
 * a frame of its fade-in: until the page has run no animation or transition for a few frames.
 */
export async function settled(popup: Locator): Promise<void> {
  await expect(popup).toBeVisible();
  // A string expression (the root tsconfig has no DOM types); its promise is awaited.
  await popup.page().evaluate(`(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const running = () => document.getAnimations().some((a) => a.playState !== 'finished' && a.playState !== 'idle');
    for (let quiet = 0, i = 0; quiet < 5 && i < 300; i += 1) {
      await frame();
      quiet = running() ? 0 : quiet + 1;
    }
  })()`);
}

/**
 * Plays the work page's player (muted, so browsers allow it without a gesture) and waits until
 * it has decoded data and its clock runs: hls.js through Media Source Extensions, or the
 * browser's own HLS.
 */
export async function expectPlays(page: Page): Promise<void> {
  // String expressions: the root tsconfig has no DOM types.
  const player = `document.querySelector('[data-testid="media-player"]')`;
  await expect(page.locator('[data-testid="media-player"]')).toBeVisible();
  await page.evaluate(`(() => { const v = ${player}; v.muted = true; return v.play(); })()`);
  await expect.poll(() => page.evaluate(`${player}.readyState`)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => page.evaluate(`${player}.currentTime`)).toBeGreaterThan(0.5);
}
