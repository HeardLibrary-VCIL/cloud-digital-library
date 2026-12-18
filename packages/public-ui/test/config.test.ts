import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig, parseConfig } from '../src/config/config.js';
import { DEFAULT_SITE, loadSite, SiteFile, siteOf } from '../src/config/site.js';
import { applyTheme, brandOf, loadTheme, Theme, themeVariables } from '../src/theme/theme.js';

function respond(body: string, init: ResponseInit = {}) {
  return vi.fn(() =>
    Promise.resolve(
      new Response(body, { headers: { 'content-type': 'application/json' }, ...init }),
    ),
  );
}

describe('config.json', () => {
  it('names the Public API; the IIIF image service defaults to its origin', async () => {
    expect(
      await loadConfig(respond(JSON.stringify({ apiBaseUrl: 'https://lib.example.org/api/v1/' }))),
    ).toEqual({
      apiBaseUrl: 'https://lib.example.org/api/v1',
      iiifImageBaseUrl: 'https://lib.example.org/iiif/3',
    });
    expect(
      parseConfig({
        apiBaseUrl: 'https://api.example.org/v1',
        iiifImageBaseUrl: 'https://images.example.org/iiif/3',
      }).iiifImageBaseUrl,
    ).toBe('https://images.example.org/iiif/3');
  });

  it('refuses a missing or invalid file, with a reason the startup page shows', async () => {
    await expect(loadConfig(respond('{}', { status: 403 }))).rejects.toThrow(
      /config.json is missing \(HTTP 403\)/,
    );
    await expect(
      loadConfig(respond('<!doctype html>', { headers: { 'content-type': 'text/html' } })),
    ).rejects.toThrow(/config.json is missing/);
    expect(() => parseConfig({})).toThrow(/apiBaseUrl/);
    expect(() => parseConfig({ apiBaseUrl: 'javascript:alert(1)' })).toThrow(/invalid/);
    expect(() => parseConfig({ apiBaseUrl: 'https://x.example.org/api?x=1' })).toThrow(/query/);
  });
});

describe('site.json', () => {
  it('fills in defaults without a file', async () => {
    expect(await loadSite(respond('{}', { status: 404 }))).toBeUndefined();
    expect(DEFAULT_SITE.tagline).toBe('Digital collections');
    expect(DEFAULT_SITE.footer.groups.map((group) => group.heading)).toEqual(['Explore', 'About']);
    expect(siteOf({ tagline: 'Maps' }).tagline).toBe('Maps');
  });

  it('ignores an invalid file (logged) rather than keep the site from starting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Links are site paths, https: or mailto: only.
    const bad = { footer: { legal: [{ label: 'x', href: 'javascript:alert(1)' }] } };
    expect(await loadSite(respond(JSON.stringify(bad)))).toBeUndefined();
    expect(await loadSite(respond(JSON.stringify({ taglin: 'typo' })))).toBeUndefined();
    expect(await loadSite(vi.fn(() => Promise.reject(new TypeError('offline'))))).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it.each(['demo', 'share'])('accepts the %s deployment’s example file', (stage) => {
    const file: unknown = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'examples', `${stage}.site.json`), 'utf8'),
    );
    const parsed = SiteFile.safeParse(file);
    expect(parsed.success, parsed.success ? '' : z.prettifyError(parsed.error)).toBe(true);
  });
});

describe('theme.json (the staff UI’s format)', () => {
  const PITT = {
    name: 'University of Pittsburgh Library System',
    shortName: 'ULS',
    radius: '0.375rem',
    fonts: { heading: "'Source Serif 4 Variable', serif" },
    signInImage: '/brand/sign-in.jpg',
    colors: {
      light: { primary: '#003594', 'primary-foreground': '#ffffff' },
      dark: { primary: '#ffb81c', 'primary-foreground': 'oklch(0.2 0.05 260)' },
    },
  };

  it('maps colours, radius and fonts to --brand-* variables, dark ones suffixed', () => {
    expect(themeVariables(Theme.parse(PITT))).toEqual({
      '--brand-primary': '#003594',
      '--brand-primary-foreground': '#ffffff',
      '--brand-primary-dark': '#ffb81c',
      '--brand-primary-foreground-dark': 'oklch(0.2 0.05 260)',
      '--brand-radius': '0.375rem',
      '--brand-font-heading': "'Source Serif 4 Variable', serif",
    });
    const root = document.createElement('html');
    applyTheme(Theme.parse(PITT), root);
    expect(root.style.getPropertyValue('--brand-primary')).toBe('#003594');
  });

  it('loads the deployment’s theme and derives the brand', async () => {
    const theme = await loadTheme(respond(JSON.stringify(PITT)));
    expect(brandOf(theme)).toMatchObject({ name: PITT.name, shortName: 'ULS' });
    expect(brandOf({ name: 'Museum of Western Art' }).shortName).toBe('MWA');
    expect(brandOf(undefined)).toMatchObject({ name: 'Cloud Digital Library', shortName: 'CDL' });
  });

  it('falls back to the default look without a usable theme file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await loadTheme(respond('{}', { status: 403 }))).toBeUndefined();
    expect(
      await loadTheme(respond('<!doctype html>', { headers: { 'content-type': 'text/html' } })),
    ).toBeUndefined();
    expect(
      await loadTheme(respond(JSON.stringify({ colors: { light: { primary: 'url(x)' } } }))),
    ).toBeUndefined();
    expect(await loadTheme(respond(JSON.stringify({ logo: 'https://evil.example/x.svg' })))).toBe(
      undefined,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
