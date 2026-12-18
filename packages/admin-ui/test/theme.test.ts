import { describe, expect, it, vi } from 'vitest';
import { applyTheme, brandOf, loadTheme, Theme, themeVariables } from '../src/theme/theme.js';

const PITT = {
  name: 'University of Pittsburgh Library System',
  shortName: 'ULS',
  radius: '0.375rem',
  fonts: { heading: "'Source Serif 4 Variable', serif" },
  colors: {
    light: { primary: '#003594', 'primary-foreground': '#ffffff' },
    dark: { primary: '#ffb81c', 'primary-foreground': 'oklch(0.2 0.05 260)' },
  },
};

function respond(body: string, init: ResponseInit = {}) {
  return vi.fn(() =>
    Promise.resolve(
      new Response(body, { headers: { 'content-type': 'application/json' }, ...init }),
    ),
  );
}

describe('theme.json', () => {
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
    // The dev server answers unknown paths with index.html.
    expect(
      await loadTheme(respond('<!doctype html>', { headers: { 'content-type': 'text/html' } })),
    ).toBeUndefined();
    expect(await loadTheme(vi.fn(() => Promise.reject(new TypeError('offline'))))).toBeUndefined();
    // Values that could load resources or escape the declaration are refused.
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
