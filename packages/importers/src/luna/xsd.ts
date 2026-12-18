import { readFileSync } from 'node:fs';
import { validateXML } from 'xmllint-wasm';

/**
 * MODS 3.8 XSD validation for converted records, with the schemas @cdl/domain's tests vendor
 * (packages/domain/test/xsd, see its README). A development tool's check: nothing deployed
 * imports it.
 */
const xsd = (file: string) =>
  readFileSync(new URL(`../../../domain/test/xsd/${file}`, import.meta.url), 'utf8');

let schemas: { mods: string; preload: { fileName: string; contents: string }[] } | undefined;

function load() {
  schemas ??= {
    // The imports name absolute loc.gov URLs; xmllint-wasm does no network IO.
    mods: xsd('mods-3-8.xsd')
      .replace('schemaLocation="http://www.loc.gov/mods/xml.xsd"', 'schemaLocation="xml.xsd"')
      .replace(
        'schemaLocation="http://www.loc.gov/standards/xlink/xlink.xsd"',
        'schemaLocation="xlink.xsd"',
      ),
    preload: [
      { fileName: 'xml.xsd', contents: xsd('xml.xsd') },
      { fileName: 'xlink.xsd', contents: xsd('xlink.xsd') },
    ],
  };
  return schemas;
}

/** Validates MODS documents against the MODS 3.8 XSD; returns xmllint's messages (none: valid). */
export async function modsXsdErrors(documents: readonly string[]): Promise<string[]> {
  if (documents.length === 0) return [];
  const { mods, preload } = load();
  const result = await validateXML({
    xml: documents.map((contents, i) => ({ fileName: `record-${i + 1}.xml`, contents })),
    schema: [{ fileName: 'mods-3-8.xsd', contents: mods }],
    preload,
    maxMemoryPages: 4096,
  });
  return result.errors.map((error) => error.rawMessage);
}
