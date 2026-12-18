import { describe, expect, it } from 'vitest';
import {
  embeddingTextOf,
  exclusionsOf,
  foldQuotes,
  isPlainQuery,
  parseQuery,
  positiveTerms,
  queryText,
  transcriptQueryText,
} from '../src/index.js';

/**
 * The query model (S1 of the search layer, ADR 0051): one parse of the search box. The tsquery
 * every list gets from it is checked in search-analyzer.test.ts, over PGlite.
 */

const LIMITS = { maxChars: 200, minAlphanumerics: 2 };
const read = (q: string) => queryText(parseQuery(q));
const embedded = (q: string) => embeddingTextOf(parseQuery(q), LIMITS);

describe('parseQuery', () => {
  it('reads CU’s boolean searches (internal search-quality report §2.4) the same for every list', () => {
    const rows: [string, string, string | undefined, string | null][] = [
      // typed, as read, embedded, excluded
      ['"Pike\'s Peak" AND "Summit"', '"Pike\'s Peak" AND "Summit"', "pike's peak summit", null],
      [
        '"Pike\'s Peak" - "Wilson Peak"',
        '"Pike\'s Peak" NOT "Wilson Peak"',
        "pike's peak",
        '"Wilson Peak"',
      ],
      [
        '"Pike\'s Peak" -"Wilson Peak"',
        '"Pike\'s Peak" NOT "Wilson Peak"',
        "pike's peak",
        '"Wilson Peak"',
      ],
      [
        '"Pike\'s Peak" NOT "Wilson Peak"',
        '"Pike\'s Peak" NOT "Wilson Peak"',
        "pike's peak",
        '"Wilson Peak"',
      ],
      [
        '“Pike’s Peak” NOT “Wilson Peak”',
        '"Pike\'s Peak" NOT "Wilson Peak"',
        "pike's peak",
        '"Wilson Peak"',
      ],
      [
        '"Pike\'s Peak" OR "Wilson Peak"',
        '"Pike\'s Peak" OR "Wilson Peak"',
        "pike's peak wilson peak",
        null,
      ],
      [
        'Photographs of “Pikes Peak”',
        'Photographs of "Pikes Peak"',
        'photographs of pikes peak',
        null,
      ],
    ];
    for (const [typed, text, embeds, excluded] of rows) {
      const node = parseQuery(typed);
      expect(queryText(node), typed).toBe(text);
      expect(embeddingTextOf(node, LIMITS), typed).toBe(embeds);
      expect(queryText(exclusionsOf(node)) || null, typed).toBe(excluded);
    }
  });

  it('reads words, phrases and their order', () => {
    expect(parseQuery('Pikes Peak')).toEqual({
      kind: 'and',
      explicit: false,
      nodes: [
        { kind: 'word', text: 'Pikes' },
        { kind: 'word', text: 'Peak', prefix: true },
      ],
    });
    expect(parseQuery('"Pikes Peak"')).toEqual({ kind: 'phrase', text: 'Pikes Peak' });
    // An unclosed quote runs to the end; its last word may still be typed.
    expect(parseQuery('"wonderful wiz')).toEqual({
      kind: 'phrase',
      text: 'wonderful wiz',
      prefix: true,
    });
    expect(read('  "a   girl"  dog ')).toBe('"a girl" dog');
  });

  it('gives NOT the tightest hold, then AND, then OR, and groups with parentheses', () => {
    expect(read('a b OR c')).toBe('a b OR c');
    expect(parseQuery('a b OR c')).toMatchObject({
      kind: 'or',
      nodes: [{ kind: 'and' }, { kind: 'word' }],
    });
    expect(read('a (b OR c)')).toBe('a (b OR c)');
    expect(read('NOT (a b) c')).toBe('NOT (a b) c');
    expect(read('a -(b or c)')).toBe('a NOT (b OR c)');
    expect(read('cats or dogs')).toBe('cats OR dogs');
    expect(read('NOT NOT a')).toBe('a');
  });

  it('never fails: misplaced operators and parentheses are ignored', () => {
    expect(read('OR a OR')).toBe('a');
    expect(read('a AND')).toBe('a');
    expect(read('a ) b (')).toBe('a b');
    expect(read('((a)')).toBe('a');
    expect(read('a - ')).toBe('a');
    expect(parseQuery('"" or - ()')).toBeNull();
    expect(parseQuery('')).toBeNull();
    // Lowercase "and" and "not" are words (English stop words), as they were.
    expect(read('salt and pepper not')).toBe('salt and pepper not');
  });

  it('keeps hyphens inside words, and minus only at the start of a term', () => {
    expect(read('self-government MS-100')).toBe('self-government MS-100');
    expect(read('-lion')).toBe('NOT lion');
    expect(read('lion -cartoon')).toBe('lion NOT cartoon');
  });

  it('lets only the last typed word (or open phrase) match as a prefix', () => {
    const prefixed = (q: string) =>
      /"text":"([^"]*)","prefix":true/.exec(JSON.stringify(parseQuery(q)))?.[1];
    expect(prefixed('Pikes Peak')).toBe('Peak');
    expect(prefixed('"Pikes Peak"')).toBeUndefined();
    expect(prefixed('lion -cart')).toBe('cart'); // under NOT, so compiled exact
    expect(prefixed('(a b)')).toBeUndefined();
    expect(prefixed('MS-100_')).toBeUndefined();
  });
});

describe('the query as one model', () => {
  it('knows a plain search: words only', () => {
    expect(isPlainQuery(parseQuery('Pikes Peak'))).toBe(true);
    expect(isPlainQuery(parseQuery("Pike's"))).toBe(true);
    expect(isPlainQuery(parseQuery('"Pikes Peak"'))).toBe(false);
    expect(isPlainQuery(parseQuery('Pikes AND Peak'))).toBe(false);
    expect(isPlainQuery(parseQuery('lion -cartoon'))).toBe(false);
    expect(isPlainQuery(parseQuery('cats or dogs'))).toBe(false);
    expect(isPlainQuery(parseQuery('(cats)'))).toBe(true);
    expect(isPlainQuery(null)).toBe(false);
  });

  it('embeds what the query asks for, never what it excludes', () => {
    expect(embedded('  The   LION ')).toBe('the lion');
    expect(embedded('lion -cartoon')).toBe('lion');
    expect(embedded('"a girl" or dog')).toBe('a girl dog');
    expect(embedded('NOT lion')).toBeUndefined();
    expect(embedded('a')).toBeUndefined();
    expect(positiveTerms(parseQuery('a OR (b NOT c)'))).toEqual(['a', 'b']);
  });

  it('folds typographic quotes and apostrophes', () => {
    expect(foldQuotes('“Pike’s” ‘a’ „b‟ 5′ 6″')).toBe('"Pike\'s" \'a\' "b" 5\' 6"');
  });

  it('writes terms as Amazon Transcribe does', () => {
    expect(transcriptQueryText('single-point 2,200 zero G')).toBe('single point 2200 0 G');
  });
});
