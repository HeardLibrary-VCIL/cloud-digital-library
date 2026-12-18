// @vitest-environment node
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { SRC_ALIAS } from '../vite.config.js';

/**
 * The staff UI's bundle budget (ADR 0030): what a browser downloads before the first screen,
 * the entry chunk with what it imports statically and the stylesheets, gzipped. Measured after
 * Cloudscape was removed (U8) at 447 KB of JavaScript and 24 KB of CSS; the budget leaves about
 * 5% headroom, so a new large dependency (or a UI kit coming back) fails `verify` and has to be
 * a decision. Chunks loaded on demand have a budget of their own (ADR 0035): hls.js, loaded by
 * the viewer to play video and audio where the browser has no HLS of its own, measured 114 KB.
 * Fonts are not counted: the browser fetches only the subsets a page uses.
 */
const BUDGET_KB = { js: 470, lazyJs: 130, css: 26 };

const root = join(import.meta.dirname, '..');

function gzipKb(source: string | Uint8Array): number {
  return gzipSync(source).byteLength / 1024;
}

describe('bundle budget', () => {
  it('keeps the gzipped JavaScript and CSS within budget', async () => {
    const result = (await build({
      root,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      // vitest sets NODE_ENV=test, which would select React's development builds.
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [react(), tailwindcss()],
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

    const size = { js: 0, lazyJs: 0, css: 0 };
    for (const [name, chunk] of chunks) {
      if (initial.has(name)) size.js += gzipKb(chunk.code);
      else size.lazyJs += gzipKb(chunk.code);
    }
    for (const output of result.output) {
      if (output.type === 'asset' && output.fileName.endsWith('.css')) {
        size.css += gzipKb(output.source);
      }
    }
    expect(size.js, `JavaScript ${size.js.toFixed(0)} KB gzip`).toBeLessThanOrEqual(BUDGET_KB.js);
    expect(size.lazyJs, `lazy JavaScript ${size.lazyJs.toFixed(0)} KB gzip`).toBeLessThanOrEqual(
      BUDGET_KB.lazyJs,
    );
    expect(size.css, `CSS ${size.css.toFixed(0)} KB gzip`).toBeLessThanOrEqual(BUDGET_KB.css);
    // A sanity floor: an empty or broken build must not pass as "small".
    expect(size.js).toBeGreaterThan(100);
    expect(size.css).toBeGreaterThan(5);
  }, 120_000);
});
