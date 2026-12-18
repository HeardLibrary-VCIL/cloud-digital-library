/**
 * Refreshes the vendored Public API document and the types generated from it:
 *
 *   npm run api:update -- <URL or file of the Public API's OpenAPI document>
 *   npm run api:update -- ../../openapi/public.json   # inside the CDL repository
 *
 * The site never imports API code; this copy is its only knowledge of the API.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { generateApiTypes } from './api-types.ts';

const root = join(import.meta.dirname, '..');
const DOCUMENT = join(root, 'src', 'api', 'public-api.openapi.json');
const SCHEMA = join(root, 'src', 'api', 'schema.d.ts');

const source = process.argv[2];
if (source === undefined) {
  console.error('usage: npm run api:update -- <URL or file of the Public API OpenAPI document>');
  process.exit(2);
}

const text = /^https?:\/\//.test(source)
  ? await fetch(source).then(async (response) => {
      if (!response.ok) throw new Error(`${source}: HTTP ${String(response.status)}`);
      return response.text();
    })
  : await readFile(resolve(process.env['INIT_CWD'] ?? process.cwd(), source), 'utf8');

const document = JSON.parse(text) as { openapi?: unknown; paths?: Record<string, unknown> };
if (typeof document.openapi !== 'string' || document.paths?.['/search'] === undefined) {
  throw new Error(`${source} is not the Public API's OpenAPI document (no /search path)`);
}

const options = (await resolveConfig(DOCUMENT)) ?? {};
await writeFile(
  DOCUMENT,
  await format(JSON.stringify(document), { ...options, filepath: DOCUMENT }),
);
await writeFile(SCHEMA, await generateApiTypes(document, SCHEMA));
console.log(`Updated ${DOCUMENT} and ${SCHEMA} (OpenAPI ${document.openapi}).`);
