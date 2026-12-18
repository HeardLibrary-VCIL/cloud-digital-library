import { expect, test, type Browser, type Page } from '@playwright/test';
import type { StaffUser } from '../integration/support/staff.js';
import { expectAccessible, run, setUp, signIn, watch, type Fixture } from './support.js';

/**
 * Slice S8 done-when (build plan §6.13): the staff UI on a deployed stage, end to end in a real
 * browser — managed-login sign-in with PKCE, works list and search, the profile-driven work
 * editor, structure reorder, the deep-zoom viewer, collections, role-based read-only views and
 * sign-out — with axe (WCAG 2.2 AA) on every screen and no CSP violation or console error.
 */

test.describe.configure({ mode: 'serial' });

let fixture: Fixture;
const pages = new Map<string, { page: Page; problems: string[] }>();

async function pageFor(browser: Browser, user: StaffUser): Promise<Page> {
  const existing = pages.get(user.username);
  if (existing !== undefined) return existing.page;
  const context = await browser.newContext();
  const page = await context.newPage();
  pages.set(user.username, { page, ...watch(page) });
  await signIn(page, fixture, user);
  return page;
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  fixture = await setUp();
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  for (const { page } of pages.values()) await page.context().close();
  await fixture.cleanup();
});

test.afterEach(() => {
  for (const [user, { problems }] of pages) {
    expect(problems, `browser problems for ${user}`).toEqual([]);
  }
});

test('an editor signs in through managed login and lands on the works list', async ({
  browser,
}) => {
  const page = await pageFor(browser, fixture.users.editor);
  await expect(page.getByRole('heading', { name: 'Works', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: `Seeded postcard ${run}` })).toBeVisible();
  await expectAccessible(page, 'works list');

  await page.getByRole('searchbox', { name: 'Search works' }).fill(`${run}-seeded`);
  await expect(page.getByRole('link', { name: `Seeded postcard ${run}` })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search works' }).fill('no-such-work-anywhere');
  await expect(page.getByText('No matching works')).toBeVisible();
});

test('the home dashboard summarises the catalogue, in light and dark mode', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.editor);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening)/ }),
  ).toBeVisible();
  const recent = page.getByRole('region', { name: 'Recently edited' });
  await expect(recent.getByRole('link', { name: `Seeded postcard ${run}` })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Counts' })).toContainText('Works');
  await expectAccessible(page, 'home (light)');
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  // Transitions are off for the switch itself; let the class go before measuring contrast.
  await expect(page.locator('html')).not.toHaveClass(/cdl-switching/);
  await expectAccessible(page, 'home (dark)');
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await expect(page.locator('html')).not.toHaveClass(/dark/);
});

test('the editor creates a work and edits its MODS record in the profile form', async ({
  browser,
}) => {
  const page = await pageFor(browser, fixture.users.editor);
  await page.goto(new URL('/works', fixture.uiUrl).href);
  await page.getByRole('link', { name: 'Create work' }).click();
  await page.getByLabel('Accession number').fill(`${run}-created`);
  await page.getByLabel('Title').fill(`Created in the browser ${run}`);
  await page.getByRole('button', { name: 'Create work' }).click();
  await expect(
    page.getByRole('heading', { name: `Created in the browser ${run}`, level: 1 }),
  ).toBeVisible();
  await expectAccessible(page, 'work editor (About)');

  // An invalid EDTF date is caught before anything is sent.
  const origin = page.getByRole('button', { name: 'Origin' });
  if ((await origin.getAttribute('aria-expanded')) !== 'true') await origin.click();
  await page.getByLabel('Date created').fill('sometime in spring');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Fix the 1 highlighted field/).first()).toBeVisible();

  await page.getByLabel('Date created').fill('1923-04');
  const subjects = page.getByRole('button', { name: 'Subjects' });
  if ((await subjects.getAttribute('aria-expanded')) !== 'true') await subjects.click();
  await page.getByRole('button', { name: 'Add subject' }).click();
  await page.getByRole('combobox', { name: /Subject kind/ }).click();
  await page.getByRole('option', { name: 'topic' }).click();
  await page.getByLabel('Subject (required)', { exact: true }).fill('Browser testing');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved version 2.')).toBeVisible();

  await page.getByRole('tab', { name: 'History' }).click();
  const versions = page.getByRole('navigation', { name: 'Versions' });
  await expect(versions.getByRole('button', { name: /^Version 2:/ })).toBeVisible();
  await expect(versions.getByRole('button', { name: /^Version 1: Created/ })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Changes' })).toContainText('Browser testing');
  await expectAccessible(page, 'work editor (History)');
});

test('the editor reorders file sets and views the images in deep zoom', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.editor);
  const { workId, fileSetIds } = fixture.seeded;
  await page.goto(new URL(`/works/${workId}?tab=structure`, fixture.uiUrl).href);
  const front = page.getByRole('img', { name: 'Thumbnail of Front' });
  await expect(front).toBeVisible();
  await expect
    .poll(() => front.evaluate((img) => (img as unknown as { naturalWidth: number }).naturalWidth))
    .toBeGreaterThan(0);
  await expectAccessible(page, 'work editor (Structure)');

  await page.getByRole('button', { name: 'Move Front down' }).click();
  await page.getByRole('button', { name: 'Save order' }).click();
  await expect(page.getByText('Saved the new order.')).toBeVisible();
  const rows = page.getByRole('list', { name: 'Access files in order' }).getByRole('listitem');
  await expect(rows.nth(0)).toContainText('Back');
  await expect(rows.nth(1)).toContainText('Front');

  // Drag and drop with the keyboard puts Front back on top.
  await page.getByRole('button', { name: 'Reorder Front' }).focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Space');
  await expect(rows.nth(0)).toContainText('Front');
  await expect(page.getByText('moved from 2')).toBeVisible();
  await page.getByRole('button', { name: 'Reset order' }).click();
  await expect(rows.nth(0)).toContainText('Back');

  const tile = page.waitForResponse(
    (response) =>
      response.url().includes(`/iiif/3/${fileSetIds[1]}/`) &&
      response.url().endsWith('/default.jpg') &&
      response.status() === 200,
  );
  await page.getByRole('tab', { name: 'Viewer' }).click();
  await expect(page.getByRole('img', { name: 'Zoomable image: Back' })).toBeVisible();
  await tile;
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expectAccessible(page, 'work editor (Viewer)');
});

test('the editor creates a collection and adds works from both sides', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.editor);
  const title = `${run} Postcards`;
  await page.goto(new URL('/collections', fixture.uiUrl).href);
  await page.getByRole('link', { name: 'Create collection' }).click();
  await page.getByLabel('Title').fill(title);
  await expect(page.getByLabel(/^Slug/)).toHaveValue(`${run.toLowerCase()}-postcards`);
  await page.getByRole('button', { name: 'Create collection' }).click();
  await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
  await expectAccessible(page, 'collection editor');

  await page.getByRole('combobox', { name: 'Add a work' }).fill(`${run}-seeded`);
  await page.getByRole('option', { name: new RegExp(`Seeded postcard ${run}`) }).click();
  await expect(page.getByRole('link', { name: `Seeded postcard ${run}` })).toBeVisible();

  await page.goto(new URL(`/works/${fixture.seeded.workId}?tab=collections`, fixture.uiUrl).href);
  await expect(page.getByRole('link', { name: title })).toBeVisible();
  await expectAccessible(page, 'work editor (Collections)');
});

test('a viewer gets read-only screens', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.viewer);
  await expect(page.getByRole('link', { name: `Seeded postcard ${run}` })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create work' })).toHaveCount(0);
  await page.getByRole('link', { name: `Seeded postcard ${run}` }).click();
  await expect(page.getByLabel('Title (required)')).toHaveAttribute('readonly', '');
  await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(page.getByText(/editing needs the editor role/)).toBeVisible();
  await expectAccessible(page, 'work editor (read-only)');
});

test('an admin deletes a work after confirming', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.admin);
  await page.getByRole('searchbox', { name: 'Search works' }).fill(`${run}-created`);
  await page.getByRole('link', { name: `Created in the browser ${run}` }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expectAccessible(page, 'delete confirmation');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText(`Deleted ${run}-created.`)).toBeVisible();
  await expect(page).toHaveURL(/\/works$/);
});

test('signing out ends the session', async ({ browser }) => {
  const page = await pageFor(browser, fixture.users.admin);
  await page.getByRole('button', { name: fixture.users.admin.username }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'You are signed out' })).toBeVisible();
  await expectAccessible(page, 'signed out');
  await page.goto(new URL('/works', fixture.uiUrl).href);
  await page.waitForURL((url) => url.href.startsWith(fixture.cognitoDomain));
});
