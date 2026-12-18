import { defineConfig } from '@playwright/test';
import { LOCAL_PORT } from './env.js';

/**
 * Browser tests of the public site (ADR 0031): `npm run test:public-site`. Read-only and
 * anonymous, so they may run against Cdl-demo. By default they build the site and serve it
 * locally with the PublicSite stack's headers (`serve.ts`), on Cdl-demo's Public API over CORS;
 * `PUBLIC_SITE_URL=https://<distribution>.cloudfront.net` runs the same tests against a deployed
 * site instead (and `PUBLIC_SITE_API` picks another API for the local run).
 * `PUBLIC_SITE_STAGE=share` expects the share stage's seeded works and site instead of demo's. They use the locally
 * installed Google Chrome, so nothing is downloaded. `PUBLIC_SITE_WEBKIT=1` also runs the video
 * and audio tests (`@av`) in Playwright's WebKit, where HLS plays natively as in Safari; it needs
 * `npx playwright install webkit` once.
 */
const deployed = process.env['PUBLIC_SITE_URL']?.replace(/\/+$/, '');
const webkit = process.env['PUBLIC_SITE_WEBKIT'] === '1';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './wake.ts',
  workers: 2,
  timeout: 120_000,
  // The database may resume from auto-pause during a run; the site waits it out by itself.
  expect: { timeout: 45_000 },
  reporter: [['list']],
  outputDir: '../../.cache/public-site-results',
  use: {
    baseURL: deployed ?? `http://localhost:${String(LOCAL_PORT)}`,
    headless: true,
    viewport: { width: 1280, height: 900 },
    // No transitions: axe then measures colours as they end up, not mid-fade.
    reducedMotion: 'reduce',
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chrome', use: { channel: 'chrome' } },
    ...(webkit ? [{ name: 'webkit', use: { browserName: 'webkit' as const }, grep: /@av/ }] : []),
  ],
  ...(deployed === undefined
    ? {
        webServer: {
          command: 'npm run build -w @cdl/public-ui && npx tsx tests/public-site/serve.ts',
          cwd: '../..',
          port: LOCAL_PORT,
          reuseExistingServer: false,
          timeout: 180_000,
        },
      }
    : {}),
});
