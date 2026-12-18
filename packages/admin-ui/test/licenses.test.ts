// @vitest-environment node
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { thirdPartyLicenses, type BundledPackage } from '../scripts/third-party-licenses.js';
import { SRC_ALIAS } from '../vite.config.js';

/**
 * Every third-party package in the browser bundle must be listed in THIRD_PARTY_LICENSES.md
 * (ADR 0006); the bundle also ships `third-party-licenses.txt` with their license texts.
 */

const root = join(import.meta.dirname, '..');
const licenses = readFileSync(join(root, '..', '..', 'THIRD_PARTY_LICENSES.md'), 'utf8');

/** Packages whose CSS Tailwind compiles into the stylesheet; they are not bundled modules. */
const COMPILED_INTO_CSS = ['tailwindcss', 'tw-animate-css'];

describe('THIRD_PARTY_LICENSES.md', () => {
  it('lists every package bundled into the staff UI, each with a license text', async () => {
    let bundled: BundledPackage[] = [];
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      // vitest sets NODE_ENV=test, which would select React's development builds.
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [react(), tailwindcss(), thirdPartyLicenses((packages) => (bundled = packages))],
      resolve: { alias: SRC_ALIAS },
      build: { write: false, sourcemap: false },
    });
    expect(bundled.map((p) => p.name)).toEqual(
      expect.arrayContaining(['react', '@base-ui/react', 'openseadragon']),
    );
    const start = licenses.indexOf('### `cdl-<stage>-ui` bucket');
    expect(start).toBeGreaterThan(-1);
    const end = licenses.indexOf('\n### ', start + 1);
    const section = licenses.slice(start, end === -1 ? undefined : end);
    for (const pkg of bundled) {
      expect(section, pkg.name).toContain(`| \`${pkg.name}\``);
      expect(section, pkg.name).toContain(pkg.license);
      expect(pkg.licenseText, `${pkg.name} ships a license file`).toBeDefined();
    }
    // No stale rows: every listed package is bundled, or compiled into the stylesheet.
    const listed = [...section.matchAll(/^\| `([^`]+)`/gm)].map((match) => match[1]);
    expect(listed.sort()).toEqual([...bundled.map((p) => p.name), ...COMPILED_INTO_CSS].sort());
  }, 120_000);
});
