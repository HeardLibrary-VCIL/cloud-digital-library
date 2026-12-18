import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CODED_TERM_SCHEMES,
  CODED_TERM_SEEDS,
  getCodedTerm,
  isCodedTermScheme,
  listCodedTerms,
  relatorCodeFor,
  syncCodedTerms,
  validateSeed,
  type CodedTermSeed,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

const seedFor = (scheme: CodedTermSeed['scheme']): CodedTermSeed => {
  const seed = CODED_TERM_SEEDS.find((candidate) => candidate.scheme === scheme);
  if (!seed) throw new Error(`no seed for ${scheme}`);
  return seed;
};

describe('seed files', () => {
  it('cover every scheme exactly once and pass validation', () => {
    expect(CODED_TERM_SEEDS.map((seed) => seed.scheme).sort()).toEqual(
      [...CODED_TERM_SCHEMES].sort(),
    );
    for (const seed of CODED_TERM_SEEDS) {
      expect(() => {
        validateSeed(seed);
      }).not.toThrow();
    }
  });

  it('record where each vocabulary came from', () => {
    for (const seed of CODED_TERM_SEEDS) {
      expect(seed.source.url).toMatch(/^https:\/\//);
      expect(seed.source.license).not.toBe('');
      expect(seed.source.retrieved).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(seedFor('rights_statement').source.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  it('hold the 12 RightsStatements.org statements, current CC tools and the MARC relators', () => {
    expect(seedFor('rights_statement').terms.map((term) => term.code)).toEqual([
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
    ]);
    expect(seedFor('license').terms.map((term) => term.id)).toContain(
      'http://creativecommons.org/licenses/by/4.0/',
    );
    expect(seedFor('marc_relator').terms.length).toBeGreaterThan(250);
  });
});

describe('coded-term repository', () => {
  it('lists a scheme in seed order', async () => {
    const terms = await listCodedTerms(t.db, 'rights_statement');
    expect(terms.map((term) => term.code)).toEqual(
      seedFor('rights_statement').terms.map((term) => term.code),
    );
    expect(terms[0]).toMatchObject({
      scheme: 'rights_statement',
      id: 'http://rightsstatements.org/vocab/InC/1.0/',
      label: 'In Copyright',
      position: 0,
      deprecated: false,
    });
  });

  it('looks up a single term by URI', async () => {
    expect(
      await getCodedTerm(t.db, 'marc_relator', 'http://id.loc.gov/vocabulary/relators/aut'),
    ).toMatchObject({ code: 'aut', label: 'author' });
    expect(await getCodedTerm(t.db, 'marc_relator', 'http://example.org/nope')).toBeUndefined();
  });

  it('syncs label changes, removals and re-additions, and leaves the rest untouched', async () => {
    const original = seedFor('license');
    const [first, second, ...rest] = original.terms;
    if (!first || !second) throw new Error('seed too short');
    const edited: CodedTermSeed = {
      ...original,
      terms: [{ ...first, label: 'Renamed' }, ...rest],
    };

    expect(await syncCodedTerms(t.db, edited)).toEqual({
      inserted: 0,
      updated: original.terms.length - 1, // positions after the removed term shift
      deprecated: 1,
      unchanged: 0,
    });
    expect((await getCodedTerm(t.db, 'license', first.id))?.label).toBe('Renamed');
    const active = await listCodedTerms(t.db, 'license');
    expect(active.map((term) => term.id)).not.toContain(second.id);
    const all = await listCodedTerms(t.db, 'license', { includeDeprecated: true });
    expect(all.find((term) => term.id === second.id)?.deprecated).toBe(true);

    expect(await syncCodedTerms(t.db, original)).toMatchObject({
      updated: original.terms.length,
      deprecated: 0,
    });
    expect((await listCodedTerms(t.db, 'license')).map((term) => term.id)).toEqual(
      original.terms.map((term) => term.id),
    );
    expect(await syncCodedTerms(t.db, original)).toEqual({
      inserted: 0,
      updated: 0,
      deprecated: 0,
      unchanged: original.terms.length,
    });
  });

  it('writes nothing when a seed is invalid', async () => {
    const original = seedFor('license');
    const [first] = original.terms;
    if (!first) throw new Error('seed too short');
    await expect(
      syncCodedTerms(t.db, { ...original, terms: [...original.terms, { ...first, code: 'dup' }] }),
    ).rejects.toThrow(/duplicate term id/);
    expect(await listCodedTerms(t.db, 'license')).toHaveLength(original.terms.length);
  });
});

describe('validateSeed', () => {
  const base: CodedTermSeed = {
    scheme: 'license',
    source: { name: 'x', url: 'https://example.org', license: 'CC0-1.0', retrieved: '2026-10-08' },
    terms: [{ id: 'https://example.org/a', code: 'a', label: 'A' }],
  };

  it.each([
    [{ ...base, scheme: 'colour' as never }, /Unknown coded-term scheme/],
    [{ ...base, terms: [] }, /no terms/],
    [{ ...base, terms: [{ id: 'not a uri', code: 'a', label: 'A' }] }, /is not a URI/],
    [{ ...base, terms: [{ id: 'https://example.org/a', code: ' ', label: 'A' }] }, /needs a code/],
    [
      { ...base, terms: [...base.terms, { id: 'https://example.org/b', code: 'a', label: 'B' }] },
      /duplicate term code/,
    ],
  ])('rejects %#', (seed, message) => {
    expect(() => {
      validateSeed(seed);
    }).toThrow(message);
  });

  it('knows the schemes', () => {
    expect(isCodedTermScheme('marc_relator')).toBe(true);
    expect(isCodedTermScheme('colour')).toBe(false);
  });
});

describe('relatorCodeFor', () => {
  it('finds the relator code of a role term, ignoring case and a plural', () => {
    expect(relatorCodeFor('photographer')).toBe('pht');
    expect(relatorCodeFor(' Photographers ')).toBe('pht');
    expect(relatorCodeFor('Author')).toBe('aut');
    expect(relatorCodeFor('sculptress')).toBeUndefined();
  });
});
