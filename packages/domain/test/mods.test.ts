import { describe, expect, it } from 'vitest';
import {
  parseMods,
  parseModsCollection,
  toModsCollectionXml,
  toModsXml,
  type ModsParseResult,
} from '../src/index.js';
import { GOLDEN, golden, goldenRecord, xsdErrors } from './support.js';

function wrap(body: string): string {
  return `<?xml version="1.0"?>
<mods xmlns="http://www.loc.gov/mods/v3" xmlns:xlink="http://www.w3.org/1999/xlink" version="3.8">
${body}
</mods>`;
}

function ok(result: ModsParseResult) {
  if (!result.ok) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
  return result;
}

describe('MODS serializer (golden)', () => {
  it.each(GOLDEN)('%s serializes to its golden XML', (name) => {
    const xml = toModsXml(goldenRecord(name));
    expect(xml).toBe(golden(`${name}.xml`, xml));
  });

  it.each(GOLDEN)('%s golden XML parses back to the same record without warnings', (name) => {
    const result = ok(parseMods(golden(`${name}.xml`, toModsXml(goldenRecord(name)))));
    expect(result.record).toStrictEqual(goldenRecord(name));
    expect(result.warnings).toStrictEqual([]);
  });

  it('every golden document and a collection of them are valid MODS 3.8', async () => {
    const records = GOLDEN.map(goldenRecord);
    const documents = [...records.map(toModsXml), toModsCollectionXml(records)];
    expect(await xsdErrors(documents)).toStrictEqual([]);
  });

  it('the XSD check rejects invalid MODS (the validator is live)', async () => {
    const errors = await xsdErrors([wrap('<titleInfo><title>x</title></titleInfo><bogus/>')]);
    expect(errors.join('\n')).toMatch(/bogus/);
  });

  it('is deterministic', () => {
    const record = goldenRecord('photograph');
    expect(toModsXml(structuredClone(record))).toBe(toModsXml(record));
  });

  it('round-trips a modsCollection', () => {
    const records = GOLDEN.map(goldenRecord);
    const result = parseModsCollection(toModsCollectionXml(records));
    expect(result.ok && result.records.map((r) => r.ok && r.record)).toStrictEqual(records);
  });
});

describe('MODS parser: security and document errors', () => {
  it('rejects external entities (XXE)', () => {
    const xml = `<?xml version="1.0"?>
<!DOCTYPE mods [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<mods xmlns="http://www.loc.gov/mods/v3"><titleInfo><title>&xxe;</title></titleInfo></mods>`;
    const result = parseMods(xml);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]?.message).toMatch(
      /XmlSecurityError: document type declarations/,
    );
  });

  it('rejects entity-expansion bombs', () => {
    const xml = `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]>
<mods xmlns="http://www.loc.gov/mods/v3"><titleInfo><title>&lol2;</title></titleInfo></mods>`;
    expect(parseMods(xml).ok).toBe(false);
  });

  it('rejects oversized documents', () => {
    const result = parseMods(wrap('<titleInfo><title>x</title></titleInfo>'), { maxLength: 50 });
    expect(!result.ok && result.errors[0]?.message).toMatch(/larger than 50/);
  });

  it('rejects malformed XML', () => {
    const result = parseMods('<mods xmlns="http://www.loc.gov/mods/v3"><titleInfo>');
    expect(!result.ok && result.errors[0]?.message).toMatch(/XmlSyntaxError/);
  });

  it('rejects a root outside the MODS namespace', () => {
    const result = parseMods('<mods><titleInfo><title>x</title></titleInfo></mods>');
    expect(!result.ok && result.errors[0]?.message).toMatch(/MODS v3 namespace/);
  });

  it('rejects a modsCollection with several records in parseMods', () => {
    const xml = toModsCollectionXml([goldenRecord('minimal'), goldenRecord('minimal')]);
    const result = parseMods(xml);
    expect(!result.ok && result.errors[0]?.message).toMatch(/expected one mods record, found 2/);
  });

  it('reports profile violations with record paths', () => {
    const result = parseMods(
      wrap(`<titleInfo type="alternative"><title>x</title></titleInfo>
<originInfo><dateCreated>circa 1890</dateCreated></originInfo>`),
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.map((e) => e.path)).toStrictEqual([
      'originInfo.dateCreated',
      'titleInfo',
    ]);
  });
});

describe('MODS parser: MODS from elsewhere', () => {
  it('maps common MODS variants onto the profile', () => {
    const result = ok(
      parseMods(
        wrap(`
  <titleInfo usage="primary"><nonSort xml:space="preserve">The </nonSort><title>  Mesa  </title></titleInfo>
  <name type="personal">
    <namePart type="family">Example</namePart><namePart type="given">Jane</namePart>
    <role><roleTerm type="text">Photographer</roleTerm><roleTerm type="code" authority="marcrelator">pht</roleTerm></role>
    <role><roleTerm type="text" valueURI="http://id.loc.gov/vocabulary/relators/aut">author</roleTerm></role>
    <role><roleTerm type="text">helper</roleTerm></role>
  </name>
  <originInfo>
    <dateCreated encoding="w3cdtf" point="start">1890</dateCreated>
    <dateCreated encoding="w3cdtf" point="end">1899</dateCreated>
    <dateCreated>1890s</dateCreated>
  </originInfo>
  <originInfo><dateIssued qualifier="questionable">1901</dateIssued><publisher>Pub</publisher></originInfo>
  <subject authority="lcsh"><topic>Mines</topic><geographic>Colorado</geographic></subject>
  <subject><name type="corporate"><namePart>Acme</namePart></name></subject>
  <location><url usage="primary display">https://example.org/a</url></location>
  <accessCondition type="useAndReproduction" xlink:href="http://rightsstatements.org/vocab/InC/1.0/">In Copyright</accessCondition>
  <language><languageTerm type="text">English</languageTerm><languageTerm type="code" authority="iso639-2b">eng</languageTerm></language>
  <recordInfo><recordContentSource>LUNA</recordContentSource></recordInfo>
  <relatedItem type="series"><titleInfo><title>S</title></titleInfo></relatedItem>
  <identifier type="local" invalid="yes">old</identifier>`),
      ),
    );
    expect(result.record).toStrictEqual({
      titleInfo: [{ nonSort: 'The', title: 'Mesa' }],
      name: [{ type: 'personal', namePart: 'Example, Jane', role: ['pht', 'aut'] }],
      originInfo: { dateCreated: '1890/1899', dateIssued: '1901?', publisher: ['Pub'] },
      language: ['eng'],
      subject: [
        { kind: 'topic', value: 'Mines', authority: 'lcsh' },
        { kind: 'geographic', value: 'Colorado', authority: 'lcsh' },
        { kind: 'name', nameType: 'corporate', value: 'Acme' },
      ],
      location: { url: [{ value: 'https://example.org/a', usage: 'primary' }] },
      accessCondition: [
        {
          type: 'use and reproduction',
          value: 'In Copyright',
          uri: 'http://rightsstatements.org/vocab/InC/1.0/',
        },
      ],
    });
    const warnings = result.warnings.map((w) => `${w.path}: ${w.message}`);
    expect(warnings).toStrictEqual(
      expect.arrayContaining([
        '/mods/titleInfo[1]/@usage: attribute is not in the CU profile; dropped',
        '/mods/titleInfo[1]/nonSort[1]/@xml:space: attribute is not in the CU profile; dropped',
        '/mods/name[1]/namePart[1]/@type: attribute is not in the CU profile; dropped',
        '/mods/name[1]: several nameParts joined with ", "',
        '/mods/name[1]/role[3]: role without a MARC relator code or relator URI; dropped',
        '/mods/originInfo[1]/dateCreated[1]: date "1890s" replaced by the start/end range',
        '/mods/subject[1]: subject with 2 components split into 2 subjects',
        '/mods/recordInfo[1]: element is not in the CU profile; dropped',
        '/mods/relatedItem[1]: relatedItem type "series" is not in the CU profile; dropped',
        '/mods/identifier[1]: invalid identifier; dropped',
      ]),
    );
  });

  it('drops elements outside the MODS namespace with a warning', () => {
    const result = ok(
      parseMods(wrap('<titleInfo><title>x</title></titleInfo><x:ext xmlns:x="urn:x">y</x:ext>')),
    );
    expect(result.warnings).toStrictEqual([
      { path: '/mods/ext[1]', message: 'element is not in the MODS namespace; dropped' },
    ]);
  });

  it('keeps text that needs escaping intact', () => {
    const record = { titleInfo: [{ title: 'a & b < c > d "e" \'f\'\r\ng\th' }] };
    const xml = toModsXml(record);
    expect(xml).toContain('a &amp; b &lt; c &gt; d "e" \'f\'&#13;\ng\th');
    expect(ok(parseMods(xml)).record).toStrictEqual(record);
  });

  it('keeps attribute values with whitespace and quotes intact', () => {
    const record = {
      titleInfo: [{ title: 't' }],
      location: { url: [{ value: 'https://example.org/x', note: 'say "hi"\tnow\nplease' }] },
    };
    expect(ok(parseMods(toModsXml(record))).record).toStrictEqual(record);
  });
});
