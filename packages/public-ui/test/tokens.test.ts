// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The default brand colours of `tokens.css` (copied from the staff UI) keep WCAG AA contrast for
 * every text-on-surface pair the components use, in light and dark mode. Deployments override
 * them through `theme.json`; its contrast is the deployment's to check (the staff UI's
 * `docs/theming/THEME-GUIDE.md`).
 */

const tokensCss = readFileSync(
  join(import.meta.dirname, '..', 'src', 'styles', 'tokens.css'),
  'utf8',
);

type Palette = Record<string, string>;

function defaults(mode: 'light' | 'dark'): Palette {
  const block = mode === 'light' ? /:root \{([^}]*)\}/ : /\.dark \{([^}]*)\}/;
  const body = block.exec(tokensCss)?.[1] ?? '';
  const palette: Palette = {};
  for (const [, token, color] of body.matchAll(
    /--([a-z-]+): (?:var\(--brand-[a-z-]+, )?(#[0-9a-f]{3,8})\)?;/g,
  )) {
    if (token !== undefined && color !== undefined) palette[token] = color;
  }
  return palette;
}

function luminance(color: string): number {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1] ?? '000000';
  const [r, g, b] = [0, 2, 4].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const TEXT_ON_SURFACE: readonly (readonly [string, string])[] = [
  ['foreground', 'background'],
  ['card-foreground', 'card'],
  ['popover-foreground', 'popover'],
  ['primary-foreground', 'primary'],
  ['primary-text', 'card'],
  ['primary-text', 'background'],
  ['secondary-foreground', 'secondary'],
  ['muted-foreground', 'card'],
  ['muted-foreground', 'background'],
  ['muted-foreground', 'secondary'],
  ['accent-foreground', 'accent'],
  ['destructive-foreground', 'destructive'],
  ['destructive', 'card'],
  ['success', 'card'],
  ['warning', 'card'],
  ['info', 'card'],
  ['viewer-foreground', 'viewer'],
];

describe('the default brand colours', () => {
  it.each(['light', 'dark'] as const)('keep AA contrast in %s mode', (mode) => {
    // The deep-zoom stage's colours are set once, on :root, for both modes.
    const palette = { ...defaults('light'), ...defaults(mode) };
    expect(Object.keys(palette).length).toBeGreaterThan(25);
    const low = TEXT_ON_SURFACE.filter(
      ([text, surface]) => contrast(palette[text] ?? '', palette[surface] ?? '') < 4.5,
    );
    expect(low).toEqual([]);
  });
});
