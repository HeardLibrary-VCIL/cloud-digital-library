/**
 * Records Public API answers into `test/fixtures/` for the component tests, which never call a
 * live API:
 *
 *   npm run fixtures:record -- https://<STAFF_UI_DOMAIN>/api/v1
 *
 * Besides the fixed requests it records the work record and IIIF manifest of the first paged
 * (book) hit and the first single-image hit, as `work-book.json`, `manifest-image.json`, ...
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';

const DIR = join(import.meta.dirname, '..', 'test', 'fixtures');

const base = process.argv[2]?.replace(/\/+$/, '');
if (base === undefined) {
  console.error(
    'usage: npm run fixtures:record -- <Public API base URL, e.g. https://host/api/v1>',
  );
  process.exit(2);
}

async function get(path: string): Promise<unknown> {
  const response = await fetch(`${base}${path}`);
  if (!response.ok) throw new Error(`${path}: HTTP ${String(response.status)}`);
  return response.json();
}

async function save(name: string, value: unknown) {
  const file = join(DIR, `${name}.json`);
  const options = (await resolveConfig(file)) ?? {};
  await writeFile(file, await format(JSON.stringify(value), { ...options, filepath: file }));
  console.log(`recorded ${name}.json`);
}

await mkdir(DIR, { recursive: true });
const FIXED: Record<string, string> = {
  search: '/search?limit=24',
  'search-oz': '/search?q=oz&limit=24',
  collections: '/collections?limit=100',
};
for (const [name, path] of Object.entries(FIXED)) await save(name, await get(path));

const browse = (await get('/search?limit=100&facetLimit=1')) as {
  items: { id: string; behavior: string }[];
};
const picks = {
  book: browse.items.find((hit) => hit.behavior === 'paged'),
  image: browse.items.find((hit) => hit.behavior !== 'paged'),
};
for (const [kind, hit] of Object.entries(picks)) {
  if (hit === undefined) continue;
  await save(`work-${kind}`, await get(`/works/${hit.id}`));
  await save(`manifest-${kind}`, await get(`/iiif/manifests/${hit.id}`));
}

// A collection's works (the collection page's scoped search): the WPA posters.
const listed = (await get('/collections?limit=100')) as { items: { id: string; slug: string }[] };
const posters = listed.items.find((item) => item.slug === 'wpa-national-park-posters');
if (posters !== undefined) {
  await save('search-collection', await get(`/search?f.collection=${posters.id}&limit=24`));
}

// Search (slice P1): a filtered answer, as the design's search screen shows it: "colorado" in
// the photochrom collection, in the 1890s.
const photochroms = listed.items.find((item) => item.slug === 'colorado-photochroms');
if (photochroms !== undefined) {
  await save(
    'search-colorado',
    await get(`/search?q=colorado&f.collection=${photochroms.id}&f.year=1890-1899&limit=24`),
  );
}
