// @vitest-environment node
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { thirdPartyLicenses, type BundledPackage } from '../scripts/third-party-licenses.js';
import { SRC_ALIAS } from '../vite.config.js';

/**
 * The bundle budget: the gzipped JavaScript and CSS a browser downloads before the first page
 * (the entry chunk and what it imports statically; lazy chunks such as the work page's
 * deep-zoom viewer are not counted). P0, with placeholder pages, measured 184 KB of JavaScript
 * and 17 KB of CSS; the budget leaves room for the search, work and home pages (P1–P3). A new large dependency fails `verify` and has to be a
 * decision: raise the budget in the same change and say why. Fonts are not counted: the
 * browser fetches only the subsets a page uses.
 */
const BUDGET_KB = { js: 240, css: 22 };

const root = join(import.meta.dirname, '..');

/**
 * Inside the repository, its THIRD_PARTY_LICENSES.md lists the site's bundled packages (ADR
 * 0006); a pulled-out copy has no such file and skips that check.
 */
const repositoryLicenses = join(root, '..', '..', 'THIRD_PARTY_LICENSES.md');
const LICENSES_SECTION = '### `cdl-<stage>-public-site` bucket';
/** Packages whose CSS Tailwind compiles into the stylesheet; they are not bundled modules. */
const COMPILED_INTO_CSS = ['tailwindcss', 'tw-animate-css'];

const gzipKb = (source: string | Uint8Array) => gzipSync(source).byteLength / 1024;

describe('the production bundle', () => {
  it('stays within budget and ships (and, in the repository, lists) the license of every bundled package', async () => {
    let bundled: BundledPackage[] = [];
    const result = (await build({
      root,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      // vitest sets NODE_ENV=test, which would select React's development builds.
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [react(), tailwindcss(), thirdPartyLicenses((packages) => (bundled = packages))],
      resolve: { alias: SRC_ALIAS },
      build: { write: false, sourcemap: false },
    })) as Rolldown.RolldownOutput;

    const chunks = new Map(
      result.output.flatMap((output) =>
        output.type === 'chunk' ? [[output.fileName, output]] : [],
      ),
    );
    const initial = new Set<string>();
    const visit = (name: string) => {
      if (initial.has(name)) return;
      initial.add(name);
      for (const imported of chunks.get(name)?.imports ?? []) visit(imported);
    };
    for (const chunk of chunks.values()) if (chunk.isEntry) visit(chunk.fileName);

    const size = { js: 0, css: 0 };
    for (const name of initial) size.js += gzipKb(chunks.get(name)?.code ?? '');
    for (const output of result.output) {
      if (output.type === 'asset' && output.fileName.endsWith('.css')) {
        size.css += gzipKb(output.source);
      }
    }
    expect(size.js, `JavaScript ${size.js.toFixed(0)} KB gzip`).toBeLessThanOrEqual(BUDGET_KB.js);
    expect(size.css, `CSS ${size.css.toFixed(0)} KB gzip`).toBeLessThanOrEqual(BUDGET_KB.css);
    // A sanity floor: an empty or broken build must not pass as "small".
    expect(size.js).toBeGreaterThan(100);
    expect(size.css).toBeGreaterThan(5);

    expect(bundled.map((p) => p.name)).toEqual(expect.arrayContaining(['react', '@base-ui/react']));
    for (const pkg of bundled) {
      expect(pkg.licenseText, `${pkg.name} ships a license file`).toBeDefined();
    }
    expect(result.output.some((output) => output.fileName === 'third-party-licenses.txt')).toBe(
      true,
    );

    if (existsSync(repositoryLicenses)) {
      const licenses = readFileSync(repositoryLicenses, 'utf8');
      const start = licenses.indexOf(LICENSES_SECTION);
      expect(start, LICENSES_SECTION).toBeGreaterThan(-1);
      const end = licenses.indexOf('\n### ', start + 1);
      const section = licenses.slice(start, end === -1 ? undefined : end);
      for (const pkg of bundled) {
        expect(section, pkg.name).toContain(`| \`${pkg.name}\``);
        expect(section, pkg.name).toContain(pkg.license);
      }
      // No stale rows: every listed package is bundled, or compiled into the stylesheet.
      const listed = [...section.matchAll(/^\| `([^`]+)`/gm)].map((match) => match[1]);
      expect(listed.sort()).toEqual([...bundled.map((p) => p.name), ...COMPILED_INTO_CSS].sort());
    }
  }, 120_000);
});
