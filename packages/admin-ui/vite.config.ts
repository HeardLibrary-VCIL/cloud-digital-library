import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { thirdPartyLicenses } from './scripts/third-party-licenses.js';

/**
 * `npm run dev -w @cdl/admin-ui` serves the UI on http://localhost:5173 against a deployed dev
 * stage: set CDL_UI_PROXY to that stage's CloudFront URL (Edge output `AdminUiUrl`); its
 * config.json, Admin API, IIIF and media paths are proxied, and dev stages accept the local
 * sign-in callback (ADR 0024). CDL_UI_THEME=<path to a theme.json> previews a deployment's
 * branding (docs/theming/THEME-GUIDE.md) instead of the stage's own `/theme.json`.
 */
const proxyTarget = process.env['CDL_UI_PROXY'];
const themeFile = process.env['CDL_UI_THEME'];

/**
 * Serves CDL_UI_THEME as `/theme.json` on the dev server, ahead of the proxy; a relative path is
 * taken from where `npm run` was started (INIT_CWD), not from this package.
 */
function localTheme(file: string): Plugin {
  return {
    name: 'cdl-local-theme',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/theme.json', (_request, response) => {
        response.setHeader('content-type', 'application/json');
        response.setHeader('cache-control', 'no-store');
        response.end(readFileSync(resolve(process.env['INIT_CWD'] ?? '.', file), 'utf8'));
      });
    },
  };
}

/** `@/…` imports (shadcn/ui's convention, see components.json) resolve into `src/`. */
export const SRC_ALIAS = { '@': fileURLToPath(new URL('./src', import.meta.url)) };

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    thirdPartyLicenses(),
    ...(themeFile !== undefined ? [localTheme(themeFile)] : []),
  ],
  resolve: { alias: SRC_ALIAS },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 4096,
  },
  server: {
    port: 5173,
    strictPort: true,
    ...(proxyTarget !== undefined
      ? {
          proxy: Object.fromEntries(
            ['/config.json', '/theme.json', '/api', '/iiif', '/media'].map((path) => [
              path,
              { target: proxyTarget, changeOrigin: true, secure: true },
            ]),
          ),
        }
      : {}),
  },
});
