/**
 * Regenerates the coded-term seeds in src/seeds/coded-terms/ from their authoritative sources
 * (build plan §6.5: regenerated, not copied from Meadow):
 *
 * - rights_statement: the RightsStatements.org data model (CC0), pinned to a commit;
 * - license: Creative Commons license metadata (RDF published at each license URI);
 * - marc_relator: the Library of Congress MARC relator list from id.loc.gov.
 *
 * Usage: npm run seeds:generate -w @cdl/db
 * Review the diff, commit it, and the next deploy's migrator loads it (new terms inserted,
 * changed ones updated, removed ones marked deprecated).
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { format } from 'prettier';
import type { CodedTermSeed, CodedTermSeedTerm } from '../src/coded-terms.js';
import { validateSeed } from '../src/coded-terms.js';

const OUT_DIR = join(import.meta.dirname, '..', 'src', 'seeds', 'coded-terms');

/** rightsstatements/data-model commit the statements are read from. */
const RIGHTS_STATEMENTS_REVISION = '93f161309fd68cc0c9217c3911630aa3a6ea6b72';

/** The 12 statements of RightsStatements.org v1.0, in the order the site lists them. */
const RIGHTS_STATEMENTS = [
  'InC',
  'InC-OW-EU',
  'InC-EDU',
  'InC-NC',
  'InC-RUU',
  'NoC-CR',
  'NoC-NC',
  'NoC-OKLR',
  'NoC-US',
  'CNE',
  'UND',
  'NKC',
] as const;

/** Current Creative Commons tools, most to least permissive. */
const CC_TOOLS = [
  ['cc0', 'publicdomain/zero/1.0'],
  ['pdm', 'publicdomain/mark/1.0'],
  ['by', 'licenses/by/4.0'],
  ['by-sa', 'licenses/by-sa/4.0'],
  ['by-nd', 'licenses/by-nd/4.0'],
  ['by-nc', 'licenses/by-nc/4.0'],
  ['by-nc-sa', 'licenses/by-nc-sa/4.0'],
  ['by-nc-nd', 'licenses/by-nc-nd/4.0'],
] as const;

const RELATORS_URL = 'https://id.loc.gov/vocabulary/relators.json';
const RELATOR_PREFIX = 'http://id.loc.gov/vocabulary/relators/';

const today = new Date().toISOString().slice(0, 10);

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { headers: { 'user-agent': 'cdl-seed-generator' } });
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
  return response.text();
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`Expected ${what}`);
  return value.trim().replace(/\s+/g, ' ');
}

async function rightsStatements(): Promise<CodedTermSeed> {
  const base = `https://raw.githubusercontent.com/rightsstatements/data-model/${RIGHTS_STATEMENTS_REVISION}`;
  const terms: CodedTermSeedTerm[] = [];
  for (const code of RIGHTS_STATEMENTS) {
    const json = JSON.parse(await fetchText(`${base}/${code}_en.json`)) as Record<string, unknown>;
    const id = asString(json['@id'], `@id of ${code}`);
    if (id !== `http://rightsstatements.org/vocab/${code}/1.0/`) {
      throw new Error(`Unexpected id ${id} for ${code}`);
    }
    terms.push({
      id,
      code,
      label: asString(json['prefLabel'], `prefLabel of ${code}`),
      description: asString(json['description'], `description of ${code}`),
    });
  }
  return {
    scheme: 'rights_statement',
    source: {
      name: 'RightsStatements.org data model',
      url: 'https://github.com/rightsstatements/data-model',
      license: 'CC0-1.0',
      retrieved: today,
      revision: RIGHTS_STATEMENTS_REVISION,
    },
    terms,
  };
}

async function licenses(): Promise<CodedTermSeed> {
  const terms: CodedTermSeedTerm[] = [];
  for (const [code, path] of CC_TOOLS) {
    const rdf = await fetchText(`https://creativecommons.org/${path}/rdf`);
    const about = /<cc:License rdf:about="([^"]+)"/.exec(rdf)?.[1];
    const title = /<dcterms:title xml:lang="en">([^<]+)<\/dcterms:title>/.exec(rdf)?.[1];
    const id = asString(about, `rdf:about of ${path}`);
    if (id !== `http://creativecommons.org/${path}/`) throw new Error(`Unexpected id ${id}`);
    const label = asString(title, `English title of ${path}`);
    terms.push({
      id,
      code,
      label: code.startsWith('by') ? `${label} (CC ${code.toUpperCase()} 4.0)` : label,
    });
  }
  return {
    scheme: 'license',
    source: {
      name: 'Creative Commons license metadata (RDF at each license URI)',
      url: 'https://creativecommons.org/licenses/',
      license: 'Facts (license names and URIs); CC marks are trademarks of Creative Commons',
      retrieved: today,
    },
    terms,
  };
}

async function relators(): Promise<CodedTermSeed> {
  const MADS = 'http://www.loc.gov/mads/rdf/v1#';
  const graph = JSON.parse(await fetchText(RELATORS_URL)) as Record<string, unknown>[];
  const value = (node: Record<string, unknown>, key: string): unknown =>
    (node[key] as { '@value'?: unknown }[] | undefined)?.[0]?.['@value'];

  const terms = graph
    // The graph also holds the scheme itself and LC's organization record; keep the relators.
    .filter(
      (node) =>
        String(node['@id']).startsWith(RELATOR_PREFIX) &&
        (node['@type'] as string[] | undefined)?.includes(`${MADS}Authority`),
    )
    .map((node) => {
      const id = asString(node['@id'], 'relator @id');
      const code = asString(value(node, `${MADS}code`), `code of ${id}`);
      if (id !== `${RELATOR_PREFIX}${code}`) {
        throw new Error(`Unexpected id ${id} for relator ${code}`);
      }
      return {
        id,
        code,
        label: asString(value(node, `${MADS}authoritativeLabel`), `label of ${id}`),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, 'en') || a.code.localeCompare(b.code));
  return {
    scheme: 'marc_relator',
    source: {
      name: 'MARC Code List for Relators (Library of Congress, id.loc.gov)',
      url: RELATORS_URL,
      license: 'Public domain (US Government work)',
      retrieved: today,
    },
    terms,
  };
}

for (const seed of await Promise.all([rightsStatements(), licenses(), relators()])) {
  validateSeed(seed);
  const file = join(OUT_DIR, `${seed.scheme}.json`);
  await writeFile(file, await format(JSON.stringify(seed), { parser: 'json' }));
  console.log(`${seed.scheme}: ${seed.terms.length} terms -> ${file}`);
}
