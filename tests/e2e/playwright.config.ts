import { defineConfig } from '@playwright/test';

/**
 * Browser end-to-end tests of the staff UI against a deployed stage; run them through
 * `npm run test:e2e -- --stage <stage>` (scripts/test-e2e.sh), which sets CDL_STAGE and the
 * AWS profile. They use the locally installed Google Chrome, so nothing is downloaded.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  // One stage, shared fixtures, one signed-in user per role: run in order.
  workers: 1,
  fullyParallel: false,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  outputDir: '../../.cache/e2e-results',
  use: {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
    // No transitions: axe then measures colours as they end up, not mid-fade.
    reducedMotion: 'reduce',
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
