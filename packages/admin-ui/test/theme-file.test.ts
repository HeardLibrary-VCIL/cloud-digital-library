// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Theme } from '../src/theme/theme.js';

/**
 * The brand colours, checked at `verify` time (docs/theming/THEME-GUIDE.md): the defaults in
 * `tokens.css` and, when the deployment has one, `infra/ui-theme.json` laid over them. The UI
 * ignores an invalid theme at startup rather than lock staff out, so a typo would otherwise only
 * show as the default look on the stage.
 */

const root = join(import.meta.dirname, '..');
const themeFile = join(root, '..', '..', 'infra', 'ui-theme.json');
const tokensCss = readFileSync(join(root, 'src', 'styles', 'tokens.css'), 'utf8');

type Mode = 'light' | 'dark';
type Palette = Record<string, string>;

/** The default colour of every token in one mode: `--primary: var(--brand-primary, #1f4e5f)`. */
function defaults(mode: Mode): Palette {
  const block = mode === 'light' ? /:root \{([^}]*)\}/ : /\.dark \{([^}]*)\}/;
  const body = block.exec(tokensCss)?.[1] ?? '';
  const palette: Palette = {};
  for (const [, token, color] of body.matchAll(
    /--([a-z-]+): var\(--brand-[a-z-]+, (#[0-9a-f]{3,8})\)/g,
  )) {
    if (token !== undefined && color !== undefined) palette[token] = color;
  }
  return palette;
}

/** WCAG 2.2 relative luminance of a `#rgb` or `#rrggbb` colour; undefined for other forms. */
function luminance(color: string): number | undefined {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)?.[1];
  if (hex === undefined) return undefined;
  const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const channel = parseInt(full.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number | undefined {
  const [la, lb] = [luminance(a), luminance(b)];
  if (la === undefined || lb === undefined) return undefined;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Text tokens and the surfaces they are drawn on; each pair needs 4.5:1 (WCAG AA). */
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
  ['sidebar-foreground', 'sidebar'],
  ['sidebar-primary-foreground', 'sidebar-primary'],
  ['sidebar-accent-foreground', 'sidebar-accent'],
];

/** Pairs below 4.5:1, as `text on surface: ratio`; pairs with a non-hex colour are skipped. */
function lowContrast(palette: Palette): string[] {
  return TEXT_ON_SURFACE.flatMap(([text, surface]) => {
    const ratio = contrast(palette[text] ?? '', palette[surface] ?? '');
    return ratio !== undefined && ratio < 4.5 ? [`${text} on ${surface}: ${ratio.toFixed(2)}`] : [];
  });
}

describe('brand colours', () => {
  it.each(['light', 'dark'] as const)('the %s defaults keep AA contrast', (mode) => {
    const palette = defaults(mode);
    expect(Object.keys(palette).length).toBeGreaterThan(25);
    expect(lowContrast(palette)).toEqual([]);
  });

  it('flags a pair below AA', () => {
    expect(lowContrast({ ...defaults('light'), 'muted-foreground': '#aaaaaa' })).toContain(
      'muted-foreground on card: 2.32',
    );
  });
});

describe.runIf(existsSync(themeFile))('infra/ui-theme.json', () => {
  // Read in the tests: a skipped describe still runs its body to collect them.
  const parse = () => Theme.safeParse(JSON.parse(readFileSync(themeFile, 'utf8')));

  it('is a valid theme whose images ship with the UI', () => {
    const parsed = parse();
    expect(parsed.success, parsed.success ? '' : z.prettifyError(parsed.error)).toBe(true);
    for (const image of [parsed.data?.logo, parsed.data?.signInImage]) {
      if (image === undefined) continue;
      expect(existsSync(join(root, 'public', image)), `public${image}`).toBe(true);
    }
  });

  it.each(['light', 'dark'] as const)('keeps AA contrast in %s mode', (mode) => {
    const palette = { ...defaults(mode), ...parse().data?.colors?.[mode] };
    expect(lowContrast(palette)).toEqual([]);
  });
});
