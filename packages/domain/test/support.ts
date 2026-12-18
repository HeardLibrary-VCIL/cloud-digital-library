import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateXML } from 'xmllint-wasm';
import { validateRecord, type ModsRecord } from '../src/index.js';

const here = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

/** Golden fixture names (`test/golden/<name>.json`, `.xml`); all synthetic until CU sends samples. */
export const GOLDEN = ['photograph', 'letter', 'minimal'] as const;

export function goldenRecord(name: string): ModsRecord {
  const result = validateRecord(JSON.parse(readFileSync(here(`golden/${name}.json`), 'utf8')));
  if (!result.ok)
    throw new Error(`golden ${name}.json is invalid: ${JSON.stringify(result.issues)}`);
  return result.record;
}

/**
 * Reads a golden output file. With `UPDATE_GOLDEN=1` it first (re)writes it from `actual`;
 * review the diff before committing.
 */
export function golden(file: string, actual: string): string {
  const path = here(`golden/${file}`);
  if (process.env['UPDATE_GOLDEN'] === '1') writeFileSync(path, actual);
  if (!existsSync(path)) throw new Error(`missing golden ${file}; run with UPDATE_GOLDEN=1`);
  return readFileSync(path, 'utf8');
}

export function fixture(file: string): string {
  return readFileSync(here(file), 'utf8');
}

/**
 * The MODS 3.8 schema and the two schemas it imports, vendored byte-for-byte in `test/xsd`
 * (see its README). The imports name absolute loc.gov URLs; xmllint-wasm does no network IO,
 * so they are pointed at the preloaded local copies.
 */
const MODS_XSD = fixture('xsd/mods-3-8.xsd')
  .replace('schemaLocation="http://www.loc.gov/mods/xml.xsd"', 'schemaLocation="xml.xsd"')
  .replace(
    'schemaLocation="http://www.loc.gov/standards/xlink/xlink.xsd"',
    'schemaLocation="xlink.xsd"',
  );
const PRELOAD = [
  { fileName: 'xml.xsd', contents: fixture('xsd/xml.xsd') },
  { fileName: 'xlink.xsd', contents: fixture('xsd/xlink.xsd') },
];

/** Validates MODS documents against the MODS 3.8 XSD; returns xmllint's error messages. */
export async function xsdErrors(documents: readonly string[]): Promise<string[]> {
  const result = await validateXML({
    xml: documents.map((contents, i) => ({ fileName: `doc-${i + 1}.xml`, contents })),
    schema: [{ fileName: 'mods-3-8.xsd', contents: MODS_XSD }],
    preload: PRELOAD,
    maxMemoryPages: 1024,
  });
  return result.errors.map((error) => error.rawMessage);
}
