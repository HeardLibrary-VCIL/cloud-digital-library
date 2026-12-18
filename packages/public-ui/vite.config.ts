import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { previewCard } from './scripts/preview-card.js';
import { thirdPartyLicenses } from './scripts/third-party-licenses.js';

/**
 * `npm run dev` serves the site on http://localhost:5174. The deployment files a host serves next
 * to `index.html` come from the environment, so the dev server can point at any deployed Public
 * API over CORS (no proxy):
 *
 * - `PUBLIC_UI_API=https://<host>/api/v1` becomes `/config.json` (`{ "apiBaseUrl": … }`);
 * - `PUBLIC_UI_SITE=<path to a site.json>` and `PUBLIC_UI_THEME=<path to a theme.json>` preview a
 *   deployment's content and branding (relative paths are taken from where `npm run` started).
 *
 * `vite build` reads the same two files, and `PUBLIC_UI_PREVIEW_IMAGE`, for the link-preview card
 * in `index.html` (`scripts/preview-card.ts`).
 */
const apiBaseUrl = process.env['PUBLIC_UI_API'];
const siteFile = process.env['PUBLIC_UI_SITE'];
const themeFile = process.env['PUBLIC_UI_THEME'];

function serveJson(path: string, body: () => string): Plugin {
  return {
    name: `cdl-public-dev${path.replace(/\W/g, '-')}`,
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(path, (_request, response) => {
        response.setHeader('content-type', 'application/json');
        response.setHeader('cache-control', 'no-store');
        response.end(body());
      });
    },
  };
}

const fromCwd = (file: string) =>
  readFileSync(resolve(process.env['INIT_CWD'] ?? '.', file), 'utf8');

/** `@/…` imports (shadcn/ui's convention) resolve into `src/`. */
export const SRC_ALIAS = { '@': fileURLToPath(new URL('./src', import.meta.url)) };

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    thirdPartyLicenses(),
    previewCard(),
    ...(apiBaseUrl !== undefined
      ? [serveJson('/config.json', () => JSON.stringify({ apiBaseUrl }))]
      : []),
    ...(siteFile !== undefined ? [serveJson('/site.json', () => fromCwd(siteFile))] : []),
    ...(themeFile !== undefined ? [serveJson('/theme.json', () => fromCwd(themeFile))] : []),
  ],
  resolve: { alias: SRC_ALIAS },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    // Fonts stay files, never `data:` URLs: the CSP allows fonts from the site's origin only.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
    // test/bundle.test.ts holds the real budget.
    chunkSizeWarningLimit: 1024,
  },
  server: { port: 5174, strictPort: true },
  preview: { port: 5174, strictPort: true },
});
