import { sql, type SQL } from 'drizzle-orm';

/**
 * The query model of search (S1 of the search layer, ADR 0051): one parse of the search box into
 * a tree, from which every list a search reads is generated, so that they all mean the same
 * thing: the records' tsquery, the transcripts' tsquery (with Amazon Transcribe's spellings),
 * the words a hit's snippet highlights, the text embedded for image and meaning matches, and the
 * query as the results heading shows it.
 *
 * Syntax, web-search style and lenient (any input parses; what is not syntax is a word):
 * - words, all required (`pikes peak`);
 * - `"a phrase"`, straight or curly quotes; an unclosed quote runs to the end;
 * - `OR` (or `or`), `AND`, `NOT` in capitals; `-word`, `-"a phrase"`, `- "a phrase"`;
 * - `( )` groups. NOT binds tightest, then AND (also between words), then OR.
 *
 * Terms reach PostgreSQL as bound parameters through `cdl_normalize` (migration 0021), the
 * analyzer the documents are indexed with, so "Pike's Peak", "Pike’s Peak" and "Pikes Peak"
 * are one phrase in records and queries alike.
 */

export type QueryNode =
  /**
   * `prefix`: the box's last token, ending in a letter or digit; unless excluded it also matches
   * as a prefix where the caller asks for that (the staff works list's search as you type, ADR
   * 0021; public search matches whole words, ADR 0053). A closing quote or parenthesis ends it.
   */
  | { readonly kind: 'word'; readonly text: string; readonly prefix?: true }
  /** `prefix`: an unclosed phrase at the end; its last word also matches as a prefix. */
  | { readonly kind: 'phrase'; readonly text: string; readonly prefix?: true }
  | { readonly kind: 'not'; readonly node: QueryNode }
  /** `explicit`: an `AND` was typed between them (shown again in the heading). */
  | { readonly kind: 'and'; readonly nodes: readonly QueryNode[]; readonly explicit: boolean }
  | { readonly kind: 'or'; readonly nodes: readonly QueryNode[] };

/** Curly and other typographic quotes as the straight ones they stand for. */
const QUOTES: Readonly<Record<string, string>> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  ʼ: "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  '″': '"',
};
const QUOTE_CHARS = new RegExp(`[${Object.keys(QUOTES).join('')}]`, 'g');

/** The search box with typographic quotes folded to straight ones (as `cdl_normalize` does). */
export function foldQuotes(text: string): string {
  return text.replace(QUOTE_CHARS, (c) => QUOTES[c] ?? c);
}

type Token =
  | { readonly type: 'word'; readonly text: string }
  | { readonly type: 'phrase'; readonly text: string; readonly open: boolean }
  | { readonly type: 'or' | 'and' | 'not' | 'open' | 'close' };

const HAS_TERM = /[\p{L}\p{N}]/u;

function tokenize(q: string): Token[] {
  const text = foldQuotes(q);
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === '"') {
      const end = text.indexOf('"', i + 1);
      const inner = text.slice(i + 1, end < 0 ? text.length : end);
      if (HAS_TERM.test(inner)) {
        tokens.push({ type: 'phrase', text: inner.replace(/\s+/g, ' ').trim(), open: end < 0 });
      }
      i = end < 0 ? text.length : end + 1;
    } else if (c === '(' || c === ')') {
      tokens.push({ type: c === '(' ? 'open' : 'close' });
      i += 1;
    } else if (c === '-' && (i === 0 || /[\s(]/.test(text.charAt(i - 1)))) {
      // `-word`, `-"phrase"`, or a lone `-` before the next term.
      tokens.push({ type: 'not' });
      i += 1;
    } else {
      let end = i;
      while (end < text.length && !/[\s"()]/.test(text.charAt(end))) end += 1;
      const word = text.slice(i, end);
      i = end;
      if (word === 'AND') tokens.push({ type: 'and' });
      else if (word === 'NOT') tokens.push({ type: 'not' });
      else if (/^or$/i.test(word)) tokens.push({ type: 'or' });
      else if (HAS_TERM.test(word)) tokens.push({ type: 'word', text: word });
    }
  }
  return tokens;
}

/** Recursive descent over the tokens; misplaced operators and parentheses are ignored. */
class Parser {
  private at = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.at];
  }

  parse(): QueryNode | null {
    const parts: QueryNode[] = [];
    while (this.at < this.tokens.length) {
      const node = this.or();
      if (node !== null) parts.push(node);
      // A stray `)` at the top level: skip it and go on.
      if (this.peek()?.type === 'close') this.at += 1;
    }
    return all(parts, false);
  }

  private or(): QueryNode | null {
    const nodes: QueryNode[] = [];
    for (;;) {
      const node = this.and();
      if (node !== null) nodes.push(node);
      if (this.peek()?.type !== 'or') break;
      this.at += 1;
    }
    if (nodes.length === 0) return null;
    if (nodes.length === 1) return nodes[0] ?? null;
    return { kind: 'or', nodes: nodes.flatMap((n) => (n.kind === 'or' ? n.nodes : [n])) };
  }

  private and(): QueryNode | null {
    const nodes: QueryNode[] = [];
    let explicit = false;
    for (;;) {
      const next = this.peek();
      if (next === undefined || next.type === 'or' || next.type === 'close') break;
      if (next.type === 'and') {
        this.at += 1;
        explicit ||= nodes.length > 0;
        continue;
      }
      const node = this.unary();
      if (node !== null) nodes.push(node);
    }
    return all(nodes, explicit);
  }

  private unary(): QueryNode | null {
    const next = this.peek();
    if (next?.type === 'not') {
      this.at += 1;
      const node = this.unary();
      if (node === null) return null;
      return node.kind === 'not' ? node.node : { kind: 'not', node };
    }
    return this.primary();
  }

  private primary(): QueryNode | null {
    const next = this.peek();
    this.at += 1;
    if (next === undefined) return null;
    switch (next.type) {
      case 'word':
        return this.at === this.tokens.length && /[\p{L}\p{M}\p{N}]$/u.test(next.text)
          ? { kind: 'word', text: next.text, prefix: true }
          : { kind: 'word', text: next.text };
      case 'phrase':
        return next.open && /[\p{L}\p{M}\p{N}]$/u.test(next.text)
          ? { kind: 'phrase', text: next.text, prefix: true }
          : { kind: 'phrase', text: next.text };
      case 'open': {
        const inner = this.or();
        if (this.peek()?.type === 'close') this.at += 1;
        return inner;
      }
      default:
        return null;
    }
  }
}

function all(nodes: readonly QueryNode[], explicit: boolean): QueryNode | null {
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0] ?? null;
  const flat = nodes.flatMap((n) => (n.kind === 'and' && n.explicit === explicit ? n.nodes : [n]));
  return { kind: 'and', nodes: flat, explicit };
}

/** The search box as a query tree; null when it has no term (empty, or operators only). */
export function parseQuery(q: string): QueryNode | null {
  return new Parser(tokenize(q)).parse();
}

/**
 * Plain words only: no phrase, no operator, no group. Only such a search also lists works by what
 * their images show or what is said in them by meaning (the fusion policy, S2).
 */
export function isPlainQuery(node: QueryNode | null): boolean {
  if (node === null) return false;
  if (node.kind === 'word') return true;
  return node.kind === 'and' && !node.explicit && node.nodes.every((n) => n.kind === 'word');
}

/** The query as the results heading shows it: phrases quoted, operators in capitals. */
export function queryText(node: QueryNode | null): string {
  if (node === null) return '';
  const inner = (child: QueryNode, parent: 'and' | 'not'): string => {
    const text = queryText(child);
    const grouped = child.kind === 'or' || (parent === 'not' && child.kind === 'and');
    return grouped ? `(${text})` : text;
  };
  switch (node.kind) {
    case 'word':
      return node.text;
    case 'phrase':
      return `"${node.text}"`;
    case 'not':
      return `NOT ${inner(node.node, 'not')}`;
    case 'and':
      return node.nodes.map((n) => inner(n, 'and')).join(node.explicit ? ' AND ' : ' ');
    case 'or':
      return node.nodes.map((n) => queryText(n)).join(' OR ');
  }
}

/** The words and phrases the query asks for, in order: none under a NOT. */
export function positiveTerms(node: QueryNode | null): string[] {
  if (node === null) return [];
  switch (node.kind) {
    case 'word':
    case 'phrase':
      return [node.text];
    case 'not':
      return [];
    case 'and':
    case 'or':
      return node.nodes.flatMap(positiveTerms);
  }
}

/**
 * What the query excludes at its top level (`lion -wizard`, `a NOT "b c"`) as one tree (any of
 * them), or null: what image and meaning matches must not have either.
 */
export function exclusionsOf(node: QueryNode | null): QueryNode | null {
  if (node === null) return null;
  const negated =
    node.kind === 'not'
      ? [node.node]
      : node.kind === 'and'
        ? node.nodes.flatMap((n) => (n.kind === 'not' ? [n.node] : []))
        : [];
  if (negated.length <= 1) return negated[0] ?? null;
  return { kind: 'or', nodes: negated };
}

/** How a term becomes a tsquery, with the term as a bound parameter. */
type TermQuery = (node: QueryNode & { readonly kind: 'word' | 'phrase' }, prefix: boolean) => SQL;

/** Stands in for an open phrase's last word until `ts_rewrite` puts the prefix there. */
const PREFIX_TERM = 'cdlprefixterm';

/**
 * A word as a prefix: the stem and the word as typed (cdl_simple, which the documents index too,
 * 0008), so a fragment past the stem (`wonderf`) still matches.
 */
const prefixQuery = (word: string): SQL =>
  sql`(cdl_prefix_tsquery('cdl_english', ${word}) || cdl_prefix_tsquery('cdl_simple', ${word}))`;

const termQuery: TermQuery = (node, prefix) => {
  if (node.kind === 'word') {
    return prefix
      ? prefixQuery(node.text)
      : sql`plainto_tsquery('cdl_english', cdl_normalize(${node.text}))`;
  }
  const words = node.text.split(' ');
  const last = words.pop();
  if (!prefix || last === undefined) {
    return sql`phraseto_tsquery('cdl_english', cdl_normalize(${node.text}))`;
  }
  if (words.length === 0) return prefixQuery(last);
  // The phrase with a placeholder for its last word keeps the distances phraseto_tsquery gives
  // stop words ("wizard of o" is wizard <2> o:*).
  return sql`ts_rewrite(
    phraseto_tsquery('cdl_english', cdl_normalize(${`${words.join(' ')} ${PREFIX_TERM}`})),
    plainto_tsquery('cdl_english', ${PREFIX_TERM}),
    ${prefixQuery(last)}
  )`;
};

/**
 * Number words Amazon Transcribe often writes as digits ("Roger, 0 G and I feel fine").
 */
const NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
};

/**
 * A term as Amazon Transcribe would have written it, or the same text when nothing differs: a
 * hyphen between letters becomes a space (`single-point` finds "single point"), thousands
 * separators go (`2,200` finds "2200", which Transcribe writes without one below 10,000), and the
 * number words zero to ten become digits (`zero G` finds "0 G").
 */
export function transcriptQueryText(q: string): string {
  return q
    .replace(/(?<=[\p{L}\p{M}])-(?=[\p{L}\p{M}])/gu, ' ')
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi, (word) =>
      String(NUMBER_WORDS[word.toLowerCase()]),
    );
}

/** A term, or it or the same as Transcribe writes it (`transcriptQueryText`) when that differs. */
const spokenTermQuery: TermQuery = (node, prefix) => {
  const spoken = transcriptQueryText(node.text);
  if (spoken === node.text) return termQuery(node, prefix);
  const as: QueryNode & { readonly kind: 'word' | 'phrase' } =
    node.kind === 'word' && /\s/.test(spoken)
      ? { kind: 'phrase', text: spoken }
      : { kind: node.kind, text: spoken };
  return sql`(${termQuery(node, prefix)} || ${termQuery(as, prefix)})`;
};

/** `prefix`: the last word may match as a prefix (never an excluded one). */
function compile(node: QueryNode, term: TermQuery, prefix: boolean): SQL {
  switch (node.kind) {
    case 'word':
      return term(node, prefix && node.prefix === true);
    case 'phrase':
      return term(node, prefix && node.prefix === true);
    case 'not':
      return sql`(!! ${compile(node.node, term, false)})`;
    case 'and':
      return sql`(${sql.join(
        node.nodes.map((n) => compile(n, term, prefix)),
        sql` && `,
      )})`;
    case 'or':
      return sql`(${sql.join(
        node.nodes.map((n) => compile(n, term, prefix)),
        sql` || `,
      )})`;
  }
}

const EMPTY = sql`''::tsquery`;

export interface QueryOptions {
  /**
   * The last plain word also matches as a prefix (the staff works list's search as you type, ADR
   * 0021). Default true; public search passes false (whole words, ADR 0053).
   */
  readonly prefix?: boolean;
  /** Each term also as Amazon Transcribe writes it, for transcript windows. */
  readonly spoken?: boolean;
}

/** The tsquery of a parsed query (an empty tsquery, which matches nothing, without terms). */
export function tsqueryOf(node: QueryNode | null, options: QueryOptions = {}): SQL {
  if (node === null) return EMPTY;
  return compile(
    node,
    options.spoken === true ? spokenTermQuery : termQuery,
    options.prefix !== false,
  );
}

/**
 * Every word the query asks for, any of them: what `ts_headline` marks in a snippet or a
 * transcript quote. Phrases are split into their words, because the text shown is not
 * normalized ("Pike's" there is `pike` and `s`, which a phrase `pike <-> peak` would never mark).
 */
export function highlightQueryOf(node: QueryNode | null, options: QueryOptions = {}): SQL {
  const prefix = options.prefix !== false;
  const term = options.spoken === true ? spokenTermQuery : termQuery;
  const words: SQL[] = [];
  const visit = (n: QueryNode) => {
    if (n.kind === 'not') return;
    if (n.kind === 'and' || n.kind === 'or') {
      n.nodes.forEach(visit);
      return;
    }
    if (n.kind === 'word') {
      words.push(term(n, prefix && n.prefix === true));
      return;
    }
    const parts = n.text.split(' ');
    parts.forEach((word, i) => {
      words.push(
        term({ kind: 'word', text: word }, prefix && n.prefix === true && i === parts.length - 1),
      );
    });
  };
  if (node !== null) visit(node);
  return words.length === 0 ? EMPTY : sql`(${sql.join(words, sql` || `)})`;
}

/** The tsquery of the staff works list's search box: the last word also as a prefix. */
export function searchQuery(q: string): SQL {
  return tsqueryOf(parseQuery(q));
}

export interface EmbeddingLimits {
  readonly maxChars: number;
  readonly minAlphanumerics: number;
}

/**
 * The text embedded for a query's image and meaning matches, or undefined when nothing worth
 * embedding is left: the terms it asks for (nothing under a NOT, no operators, no quotes),
 * lowercased, spaces collapsed, cut to `maxChars`; at least `minAlphanumerics` letters or digits.
 */
export function embeddingTextOf(
  node: QueryNode | null,
  limits: EmbeddingLimits,
): string | undefined {
  const text = positiveTerms(node)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, limits.maxChars)
    .trimEnd();
  const alphanumerics = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  return alphanumerics >= limits.minAlphanumerics ? text : undefined;
}
