/**
 * Serves the built public site (`packages/public-ui/dist`) on http://localhost:5175 the way its
 * PublicSite stack does: the stack's Content-Security-Policy and security headers, SPA routing
 * (paths without a file extension get `/index.html`), a missing file answered with the site and
 * a 404, a year's immutable caching for `/assets/*` and `no-cache` for the rest, and the
 * deployment files: `config.json` from `PUBLIC_SITE_API` (default: the Public API of the stage
 * `PUBLIC_SITE_STAGE` names, demo unless set, from cdl.local.json or the Cdl-<stage>-Edge
 * outputs; `env.ts`), `site.json` from `examples/<stage>.site.json`, `theme.json` `{}`.
 *
 *   npm run build -w @cdl/public-ui && npx tsx tests/public-site/serve.ts
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { publicSiteContentSecurityPolicy } from '../../infra/lib/stacks/public-site-stack.js';
import { LOCAL_PORT, publicApi, SITE_STAGE } from './env.js';

const apiBaseUrl = await publicApi();
const siteDir = join(import.meta.dirname, '..', '..', 'packages', 'public-ui');
const dist = join(siteDir, 'dist');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

const generated: Record<string, string> = {
  '/config.json': JSON.stringify({ apiBaseUrl }),
  '/site.json': readFileSync(join(siteDir, 'examples', `${SITE_STAGE}.site.json`), 'utf8'),
  '/theme.json': '{}',
};

const headers = {
  'content-security-policy': publicSiteContentSecurityPolicy(new URL(apiBaseUrl).origin),
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

if (!existsSync(join(dist, 'index.html'))) {
  throw new Error(`${dist}/index.html is missing: run npm run build -w @cdl/public-ui first`);
}

createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  let path = normalize(decodeURIComponent(url.pathname));
  const last = path.slice(path.lastIndexOf('/') + 1);
  if (!last.includes('.')) path = '/index.html';
  const file = join(dist, path);
  const known = generated[path] !== undefined || (existsSync(file) && statSync(file).isFile());
  const served = known ? path : '/index.html';
  const body = generated[served] ?? readFileSync(join(dist, served));
  response.writeHead(known ? 200 : 404, {
    ...headers,
    'content-type': TYPES[extname(served)] ?? 'application/octet-stream',
    'cache-control': served.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}).listen(LOCAL_PORT, () => {
  console.log(`public site on http://localhost:${String(LOCAL_PORT)} (API ${apiBaseUrl})`);
});
