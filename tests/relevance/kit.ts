/**
 * The search relevance kit (S0 of the internal search-quality report, §7): CU's 20 searches of 2026-11-20
 * (§2.1) and the kit's own transcript searches, with their judgments, as one list that two
 * runners share:
 *
 * - `packages/public-api/test/relevance-kit.test.ts` runs them through the Public API over the
 *   PGlite fixture (`fixture.ts`, about 80 works modelled on demo's) and asserts `EXPECTED`;
 * - `scripts/search-relevance.ts` runs them read-only against a deployed stage (demo) and prints
 *   the same measures beside the report's numbers.
 *
 * Every change to search must keep the fixture's numbers as `EXPECTED` says, or change them
 * there on purpose. `BASELINE` is what the code measured before the search layer (main at
 * b61543f), kept so later slices show what they changed.
 */

/** A judgment: which works a search should find, from everything the work says. */
export interface Judgment {
  readonly label: string;
  readonly test: (text: string) => boolean;
}

const mentions = (label: string, pattern: RegExp): Judgment => ({
  label,
  test: (text) => pattern.test(text.replace(/[’‘]/g, "'")),
});

/** "Relevant means the record's MODS text mentions the subject" (§4.2). */
export const PIKES_PEAK = mentions("mentions Pike's Peak", /pike'?s peak/i);
export const WILSON_PEAK = mentions('mentions Wilson Peak', /wilson peak/i);
export const PIKES_OR_WILSON = mentions(
  "mentions Pike's Peak or Wilson Peak",
  /pike'?s peak|wilson peak/i,
);
export const PIKES_AND_SUMMIT: Judgment = {
  label: "mentions Pike's Peak and a summit",
  test: (text) => PIKES_PEAK.test(text) && /summit/i.test(text),
};
export const FOLK_MUSIC = mentions(
  'is about folk music: the subject Folk (Music), or folk music, songs or singers',
  /folk \(music\)|folk (music|songs?|singers?|ballads?)/i,
);
export const LONGS_PEAK = mentions("says Long's Peak", /long'?s peak/i);
export const FOREST_FIRE = mentions('says forest fire', /forest fire/i);

/** The two works that depict Pike's Peak (§2.1). */
export const PIKES_PEAK_DEPICTIONS = ['SI-SAAM-2004-29-46', 'PHC-0002'] as const;

/** A later slice that a search's report numbers wait for (S3's facets: `FACET_CHECKS`). */
export type Slice = 'S5';

export interface KitQuery {
  readonly id: string;
  /** As typed (curly quotes and apostrophes as CU's browsers sent them). */
  readonly q: string;
  /** `f.subject`, as clicked in the facet panel. */
  readonly subject?: string;
  /** CU's search (row of §2.1), or the kit's own. */
  readonly row?: number;
  readonly relevant?: Judgment;
  /** Works whose ranks are measured (1 is first), in this order. */
  readonly track?: readonly string[];
  /** What the report's prototype reached that needs a later slice. */
  readonly later?: readonly { readonly slice: Slice; readonly expect: string }[];
}

export const KIT: readonly KitQuery[] = [
  { id: 'pikes-peak', row: 1, q: 'Pikes Peak', relevant: PIKES_PEAK },
  { id: 'pikes-peak-quoted', row: 2, q: '"Pikes Peak"', relevant: PIKES_PEAK },
  { id: 'pikes-peak-apostrophe', row: 3, q: "Pike's Peak", relevant: PIKES_PEAK },
  { id: 'pikes-peak-apostrophe-quoted', row: 4, q: '"Pike\'s Peak"', relevant: PIKES_PEAK },
  { id: 'and-summit', row: 5, q: '"Pike\'s Peak" AND "Summit"', relevant: PIKES_AND_SUMMIT },
  { id: 'minus-wilson', row: 6, q: '"Pike\'s Peak" - "Wilson Peak"', relevant: PIKES_PEAK },
  { id: 'not-wilson', row: 7, q: '"Pike\'s Peak" NOT "Wilson Peak"', relevant: PIKES_PEAK },
  { id: 'not-wilson-curly', row: 7, q: '“Pike’s Peak” NOT “Wilson Peak”', relevant: PIKES_PEAK },
  { id: 'or-wilson', row: 8, q: '"Pike\'s Peak" OR "Wilson Peak"', relevant: PIKES_OR_WILSON },
  {
    id: 'pikes',
    row: 9,
    q: "Pike's",
    relevant: PIKES_PEAK,
  },
  {
    id: 'pikes-mountains-colorado',
    row: 10,
    q: "Pike's",
    subject: 'Mountains--Colorado',
    relevant: PIKES_PEAK,
  },
  {
    id: 'photographs',
    row: 11,
    q: 'Photographs of Pikes Peak',
    track: PIKES_PEAK_DEPICTIONS,
    later: [{ slice: 'S5', expect: 'both depictions #1 and #2 (2 of 3 words must match)' }],
  },
  {
    id: 'photographs-curly-quotes',
    row: 12,
    q: 'Photographs of “Pikes Peak”',
    track: PIKES_PEAK_DEPICTIONS,
  },
  {
    id: 'photographs-curly-apostrophe',
    row: 13,
    q: 'Photographs of Pike’s Peak',
    track: PIKES_PEAK_DEPICTIONS,
    later: [{ slice: 'S5', expect: 'both depictions #1 and #2' }],
  },
  {
    id: 'photoprint',
    row: 14,
    q: "Photoprint of Pike's Peak",
    relevant: PIKES_PEAK,
    later: [{ slice: 'S5', expect: 'the Pike’s Peak mentions in the top 24 (2 of 3 words)' }],
  },
  {
    id: 'orange-cat',
    row: 15,
    q: 'Orange Cat',
  },
  { id: 'folk-music-quoted', row: 16, q: '"Folk music"', relevant: FOLK_MUSIC },
  { id: 'folk-music', row: 17, q: 'Folk music', relevant: FOLK_MUSIC },
  {
    id: 'folk',
    row: 18,
    q: 'Folk',
    relevant: FOLK_MUSIC,
  },
  { id: 'music', row: 19, q: 'Music', relevant: FOLK_MUSIC },
  {
    id: 'people-performing',
    row: 20,
    q: 'people performing folk music',
    relevant: FOLK_MUSIC,
    later: [{ slice: 'S5', expect: 'keyword matches with 3 of 4 words' }],
  },
  // The kit's own: what is said in a film, by keyword and by meaning.
  { id: 'longs-peak-quoted', q: '"Longs Peak"', relevant: LONGS_PEAK },
  { id: 'forest-fire', q: 'forest fire', relevant: FOREST_FIRE },
  { id: 'forest-fire-quoted', q: '"forest fire"', relevant: FOREST_FIRE },
];

/** What the kit measures of one search, over every page of its results. */
export interface Measures {
  /** The response's `total`. */
  readonly total: number;
  /** Works matched by keyword (in the record or in what is said). */
  readonly keyword: number;
  /** Works matched only by image or by meaning. */
  readonly other: number;
  /** Relevant works among all results, the first 10 and the first 24 (one page of the site). */
  readonly relevant?: number;
  readonly relevantAt10?: number;
  readonly relevantAt24?: number;
  /** Image- or meaning-only works among the first 24. */
  readonly otherAt24: number;
  /** Ranks of the tracked works (null when not found). */
  readonly ranks?: readonly (number | null)[];
}

/** A hit as the kit reads it from GET /search (any version of the response). */
export interface KitHit {
  readonly accessionNumber: string;
  /** Since S2 (ADR 0052); null without a query. */
  readonly band?: 'keyword' | 'similar' | null;
  readonly match: {
    readonly keyword: number | null;
    /** Absent before transcripts (a stage deployed before them). */
    readonly moments?: readonly { readonly via: readonly string[] }[];
  } | null;
}

/** Whether a hit matched by keyword: its band, or (before bands) its match. */
export function byKeyword(hit: KitHit): boolean {
  if (hit.band !== undefined && hit.band !== null) return hit.band === 'keyword';
  const match = hit.match;
  if (match === null) return true;
  return (
    match.keyword !== null || (match.moments ?? []).some((moment) => moment.via.includes('keyword'))
  );
}

/**
 * The measures of a search's results; `relevant` judges a hit. `judgedAll: false` when only the
 * first 24 were judged (no `relevant` over all hits).
 */
export function measure(
  query: KitQuery,
  total: number,
  hits: readonly KitHit[],
  relevant: (hit: KitHit) => boolean,
  judgedAll = true,
): Measures {
  const keyword = hits.filter(byKeyword).length;
  const count = (list: readonly KitHit[]) => list.filter(relevant).length;
  return {
    total,
    keyword,
    other: hits.length - keyword,
    ...(query.relevant !== undefined
      ? {
          ...(judgedAll ? { relevant: count(hits) } : {}),
          relevantAt10: count(hits.slice(0, 10)),
          relevantAt24: count(hits.slice(0, 24)),
        }
      : {}),
    otherAt24: hits.slice(0, 24).filter((hit) => !byKeyword(hit)).length,
    ...(query.track !== undefined
      ? {
          ranks: query.track.map((accession) => {
            const at = hits.findIndex((hit) => hit.accessionNumber === accession);
            return at < 0 ? null : at + 1;
          }),
        }
      : {}),
  };
}

type Table = Readonly<Record<string, Measures>>;

/**
 * The fixture's measures before the search layer (main at b61543f: websearch_to_tsquery with a
 * prefix on the last word, every image match fused 1:1 by reciprocal rank and counted).
 */
export const BASELINE: Table = {
  'pikes-peak': {
    total: 45,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  'pikes-peak-quoted': {
    total: 43,
    keyword: 10,
    other: 33,
    relevant: 10,
    relevantAt10: 6,
    relevantAt24: 10,
    otherAt24: 14,
  },
  'pikes-peak-apostrophe': {
    total: 45,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  'pikes-peak-apostrophe-quoted': {
    total: 37,
    keyword: 4,
    other: 33,
    relevant: 4,
    relevantAt10: 4,
    relevantAt24: 4,
    otherAt24: 20,
  },
  'and-summit': {
    total: 35,
    keyword: 1,
    other: 34,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 23,
  },
  'minus-wilson': {
    total: 34,
    keyword: 4,
    other: 30,
    relevant: 4,
    relevantAt10: 4,
    relevantAt24: 4,
    otherAt24: 20,
  },
  'not-wilson': {
    total: 32,
    keyword: 0,
    other: 32,
    relevant: 2,
    relevantAt10: 0,
    relevantAt24: 1,
    otherAt24: 24,
  },
  'not-wilson-curly': {
    total: 32,
    keyword: 0,
    other: 32,
    relevant: 2,
    relevantAt10: 0,
    relevantAt24: 1,
    otherAt24: 24,
  },
  'or-wilson': {
    total: 34,
    keyword: 23,
    other: 11,
    relevant: 23,
    relevantAt10: 10,
    relevantAt24: 22,
    otherAt24: 2,
  },
  pikes: {
    total: 42,
    keyword: 19,
    other: 23,
    relevant: 12,
    relevantAt10: 3,
    relevantAt24: 8,
    otherAt24: 10,
  },
  'pikes-mountains-colorado': {
    total: 22,
    keyword: 0,
    other: 22,
    relevant: 0,
    relevantAt10: 0,
    relevantAt24: 0,
    otherAt24: 22,
  },
  photographs: { total: 35, keyword: 1, other: 34, otherAt24: 23, ranks: [25, 1] },
  'photographs-curly-quotes': { total: 35, keyword: 1, other: 34, otherAt24: 23, ranks: [25, 1] },
  'photographs-curly-apostrophe': {
    total: 35,
    keyword: 1,
    other: 34,
    otherAt24: 23,
    ranks: [25, 1],
  },
  photoprint: {
    total: 35,
    keyword: 1,
    other: 34,
    relevant: 2,
    relevantAt10: 2,
    relevantAt24: 2,
    otherAt24: 23,
  },
  'orange-cat': { total: 8, keyword: 3, other: 5, otherAt24: 5 },
  'folk-music-quoted': {
    total: 16,
    keyword: 8,
    other: 8,
    relevant: 8,
    relevantAt10: 7,
    relevantAt24: 8,
    otherAt24: 8,
  },
  'folk-music': {
    total: 18,
    keyword: 12,
    other: 6,
    relevant: 9,
    relevantAt10: 6,
    relevantAt24: 9,
    otherAt24: 6,
  },
  folk: {
    total: 19,
    keyword: 13,
    other: 6,
    relevant: 9,
    relevantAt10: 5,
    relevantAt24: 9,
    otherAt24: 6,
  },
  music: {
    total: 18,
    keyword: 18,
    other: 0,
    relevant: 9,
    relevantAt10: 5,
    relevantAt24: 9,
    otherAt24: 0,
  },
  'people-performing': {
    total: 13,
    keyword: 0,
    other: 13,
    relevant: 5,
    relevantAt10: 4,
    relevantAt24: 5,
    otherAt24: 13,
  },
  'longs-peak-quoted': {
    total: 35,
    keyword: 0,
    other: 35,
    relevant: 0,
    relevantAt10: 0,
    relevantAt24: 0,
    otherAt24: 24,
  },
  'forest-fire': {
    total: 2,
    keyword: 1,
    other: 1,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 1,
  },
  'forest-fire-quoted': {
    total: 2,
    keyword: 1,
    other: 1,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 1,
  },
};

/**
 * The fixture's measures after S1 (query model and analyzer, ADR 0051): the keyword side fixed,
 * the image matches still flooding the totals and the first page.
 */
export const AFTER_S1: Table = {
  ...BASELINE,
  // S1: one analyzer, so the phrase matches "Pike's Peak" too (the prairie dogs).
  'pikes-peak-quoted': {
    total: 45,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S1: and "Pike's Peak" matches "Pikes Peak" (4 -> 12).
  'pikes-peak-apostrophe-quoted': {
    total: 45,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S1: one parse for every list: `- "Wilson Peak"` excludes it from records and images alike.
  'minus-wilson': {
    total: 26,
    keyword: 12,
    other: 14,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S1: NOT is an operator, no longer a stop word (0 -> 12 keyword), and is not embedded.
  'not-wilson': {
    total: 26,
    keyword: 12,
    other: 14,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S1: curly quotes are quotes.
  'not-wilson-curly': {
    total: 26,
    keyword: 12,
    other: 14,
    relevant: 12,
    relevantAt10: 6,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S1: both phrases in either spelling (23 -> 31 keyword).
  'or-wilson': {
    total: 42,
    keyword: 31,
    other: 11,
    relevant: 31,
    relevantAt10: 10,
    relevantAt24: 22,
    otherAt24: 2,
  },
  // S1: "Pike's" is "Pikes" in records too, which reorders the prefix matches.
  pikes: {
    total: 42,
    keyword: 19,
    other: 23,
    relevant: 12,
    relevantAt10: 2,
    relevantAt24: 7,
    otherAt24: 10,
  },
  // S1: transcripts share the analyzer: "Long’s Peak" is said in a film.
  'longs-peak-quoted': {
    total: 36,
    keyword: 1,
    other: 35,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 23,
  },
};

/**
 * The fixture's measures after S2 (fusion policy and honest counts, ADR 0052). Keyword matches
 * first and counted; image and meaning matches after them in their own band (`other`), not
 * counted, and none for a phrase or an operator. The report's prototype (F1a) on demo: 12 · 10 ·
 * 12 for every Pikes Peak spelling and NOT, 31 · 10 · 24 for OR, 8 · 8 · 8 and 12 · 8 · 9 for
 * folk music, 0 plus the pictures for Pike's + Mountains--Colorado.
 */
export const AFTER_S2: Table = {
  // S2: total counts the 12 keyword matches; the 33 lookalike peaks follow them, labelled.
  'pikes-peak': {
    total: 12,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 12,
  },
  // S2: a phrase asks for records that say it: no image band.
  'pikes-peak-quoted': {
    total: 12,
    keyword: 12,
    other: 0,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 0,
  },
  'pikes-peak-apostrophe': {
    total: 12,
    keyword: 12,
    other: 33,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 12,
  },
  'pikes-peak-apostrophe-quoted': {
    total: 12,
    keyword: 12,
    other: 0,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 0,
  },
  // S2: AND is an operator: the one record, no band (was 35 results).
  'and-summit': {
    total: 1,
    keyword: 1,
    other: 0,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 0,
  },
  'minus-wilson': {
    total: 12,
    keyword: 12,
    other: 0,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 0,
  },
  'not-wilson': {
    total: 12,
    keyword: 12,
    other: 0,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 0,
  },
  'not-wilson-curly': {
    total: 12,
    keyword: 12,
    other: 0,
    relevant: 12,
    relevantAt10: 10,
    relevantAt24: 12,
    otherAt24: 0,
  },
  // S2: 31 keyword matches, every one relevant in the first 24.
  'or-wilson': {
    total: 31,
    keyword: 31,
    other: 0,
    relevant: 31,
    relevantAt10: 10,
    relevantAt24: 24,
    otherAt24: 0,
  },
  pikes: {
    total: 19,
    keyword: 19,
    other: 23,
    relevant: 12,
    relevantAt10: 3,
    relevantAt24: 12,
    otherAt24: 5,
  },
  // S2: no record has both: total 0, and the 22 pictures in their own band.
  'pikes-mountains-colorado': {
    total: 0,
    keyword: 0,
    other: 22,
    relevant: 0,
    relevantAt10: 0,
    relevantAt24: 0,
    otherAt24: 22,
  },
  photographs: { total: 1, keyword: 1, other: 34, otherAt24: 23, ranks: [25, 1] },
  // S2: a phrase: the strict match only (PHC-0002), no band.
  'photographs-curly-quotes': { total: 1, keyword: 1, other: 0, otherAt24: 0, ranks: [null, 1] },
  'photographs-curly-apostrophe': {
    total: 1,
    keyword: 1,
    other: 34,
    otherAt24: 23,
    ranks: [25, 1],
  },
  photoprint: {
    total: 1,
    keyword: 1,
    other: 34,
    relevant: 2,
    relevantAt10: 2,
    relevantAt24: 2,
    otherAt24: 23,
  },
  'orange-cat': { total: 3, keyword: 3, other: 5, otherAt24: 5 },
  // S2: 8 records, no music in general.
  'folk-music-quoted': {
    total: 8,
    keyword: 8,
    other: 0,
    relevant: 8,
    relevantAt10: 8,
    relevantAt24: 8,
    otherAt24: 0,
  },
  'folk-music': {
    total: 12,
    keyword: 12,
    other: 6,
    relevant: 9,
    relevantAt10: 8,
    relevantAt24: 9,
    otherAt24: 6,
  },
  folk: {
    total: 13,
    keyword: 13,
    other: 6,
    relevant: 9,
    relevantAt10: 6,
    relevantAt24: 9,
    otherAt24: 6,
  },
  music: {
    total: 18,
    keyword: 18,
    other: 0,
    relevant: 9,
    relevantAt10: 4,
    relevantAt24: 9,
    otherAt24: 0,
  },
  'people-performing': {
    total: 0,
    keyword: 0,
    other: 13,
    relevant: 5,
    relevantAt10: 4,
    relevantAt24: 5,
    otherAt24: 13,
  },
  // S2: the film that says it, and no band.
  'longs-peak-quoted': {
    total: 1,
    keyword: 1,
    other: 0,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 0,
  },
  // S2: the film that says it first; the lookout film, which means it, in the band.
  'forest-fire': {
    total: 1,
    keyword: 1,
    other: 1,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 1,
  },
  'forest-fire-quoted': {
    total: 1,
    keyword: 1,
    other: 0,
    relevant: 1,
    relevantAt10: 1,
    relevantAt24: 1,
    otherAt24: 0,
  },
};

/**
 * The fixture's measures now, after S4 (whole words, ADR 0053): what the kit asserts. The last
 * word no longer matches as a prefix, so the junk the report measured on demo goes (Orange Cat
 * 65 -> 2 keyword matches, Folk 148 -> 113): here "Orange grower's catalogue", the folktale and
 * the weathervane's musician leave the keyword matches (a picture of them may still be in the
 * band), and Pike's no longer finds the pikemen. Everything else is as S2 left it.
 */
export const EXPECTED: Table = {
  ...AFTER_S2,
  // S4: no "Pikemen at the gate" (pike:*); the 12 Pike's Peak records stay, one more in the top 10.
  pikes: {
    total: 18,
    keyword: 18,
    other: 23,
    relevant: 12,
    relevantAt10: 4,
    relevantAt24: 12,
    otherAt24: 6,
  },
  // S4: "Orange grower's catalogue" no longer matches cat:* (the report's 65 -> 2 on demo).
  'orange-cat': { total: 2, keyword: 2, other: 5, otherAt24: 5 },
  // S4: no "musician" (music:*); the 9 folk music records all in the top 10.
  'folk-music': {
    total: 11,
    keyword: 11,
    other: 7,
    relevant: 9,
    relevantAt10: 9,
    relevantAt24: 9,
    otherAt24: 7,
  },
  // S4: no folktale (folk:*; the report's 148 -> 113 on demo).
  folk: {
    total: 12,
    keyword: 12,
    other: 6,
    relevant: 9,
    relevantAt10: 7,
    relevantAt24: 9,
    otherAt24: 6,
  },
  // S4: no musician; the weathervane is in the band by its picture.
  music: {
    total: 17,
    keyword: 17,
    other: 1,
    relevant: 9,
    relevantAt10: 5,
    relevantAt24: 9,
    otherAt24: 1,
  },
};

/** What typing a search suggests: its first suggestions as `kind: label`, best first. */
export interface SuggestionCheck {
  readonly typed: string;
  /** The first suggestions, in order; empty: nothing is suggested. */
  readonly first: readonly string[];
}

/**
 * S4 (ADR 0053): while typing, CU's searches suggest the headings they were after, one choice
 * from the facet filter the report recommends (Folk (Music) for Emma; Pikes Peak, the place, for
 * Sarah), and the fragments that used to match junk suggest only headings that have the words.
 */
export const SUGGESTIONS: readonly SuggestionCheck[] = [
  { typed: 'folk', first: ['subject: Folk (Music)', 'name: Folkes, Martin, 1690-1754'] },
  { typed: 'folk m', first: ['subject: Folk (Music)'] },
  // S3 (ADR 0054): geographic headings are places.
  { typed: 'pike’s', first: ['subject: Pikes Peak', 'place: Pikes Peak (Colo.)'] },
  { typed: 'pikes pe', first: ['subject: Pikes Peak', 'place: Pikes Peak (Colo.)'] },
  { typed: 'wilson pe', first: ['place: Wilson Peak', 'title: Wilson Peak across the meadow'] },
  {
    typed: 'orange ca',
    first: [
      'title: Cat on an orange cushion',
      "title: Orange grower's catalogue",
      'title: Orange tabby cat',
    ],
  },
  // S3: "Musical Instruments" and "Musical instruments" are one heading now, with more works.
  { typed: 'music', first: ['subject: Musical Instruments', 'subject: Music'] },
  { typed: 'rat', first: [] },
];

/**
 * Demo's numbers in the report (§2.1 and §4.2): today's as CU saw them, and the prototype's
 * keyword-first policy (F1a) on demo's whole corpus; total · relevant in the top 10 · in the top
 * 24 where it measured them. The demo check prints them beside what it measures.
 */
export const REPORT: Readonly<
  Record<string, { readonly today: string; readonly prototype: string }>
> = {
  'pikes-peak': { today: '182 · 5 · 12 (12 keyword)', prototype: '12 · 10 · 12 (+170 images)' },
  'pikes-peak-quoted': { today: '180 · 5 · 10 (10 keyword)', prototype: '12 · 10 · 12' },
  'pikes-peak-apostrophe': { today: '187 · 5 · 12 (12 keyword)', prototype: '12 · 10 · 12' },
  'pikes-peak-apostrophe-quoted': { today: '179 · 4 · 4 (4 keyword)', prototype: '12 · 10 · 12' },
  'and-summit': { today: '172 · 1 · 1 (1 keyword)', prototype: '1 · 1 · 1' },
  'minus-wilson': { today: '158 · 4 · 4 (4 keyword)', prototype: '12 · 10 · 12' },
  'not-wilson': { today: '168 · 1 · 1 (0 keyword)', prototype: '12 · 10 · 12' },
  'not-wilson-curly': { today: '53 · 0 · 0 (0 keyword; §2.3)', prototype: '12 · 10 · 12' },
  'or-wilson': { today: '162 · 10 · 17 (22 keyword)', prototype: '31 · 10 · 24' },
  pikes: { today: '545 · 1 · 1 (383 keyword)', prototype: '376 · 1 · 2' },
  'pikes-mountains-colorado': { today: '120 (0 keyword)', prototype: '0 (+120 images)' },
  photographs: { today: '137; depictions #1, #14', prototype: '132; #1, #2 (S5)' },
  'photographs-curly-quotes': { today: '93; #1, #83', prototype: '1 (PHC-0002)' },
  'photographs-curly-apostrophe': { today: '153; #1, #45', prototype: '#1, #2 (S5)' },
  photoprint: { today: '176 · 2 · 2 (1 keyword)', prototype: '15 · 10 · 12 (S5)' },
  'orange-cat': { today: '264 (65 keyword)', prototype: '2 (+199 images)' },
  'folk-music-quoted': { today: '206 · 5 · 8 (8 keyword)', prototype: '8 · 8 · 8' },
  'folk-music': { today: '209 · 4 · 9 (12 keyword)', prototype: '12 · 8 · 9 (+197)' },
  folk: { today: '348 (148 keyword)', prototype: '113 keyword' },
  music: { today: '3,222 (2,855 keyword)', prototype: '2,754 (+82)' },
  'people-performing': { today: '200 · 0 · 0 (0 keyword)', prototype: '3 · 2 · 2 (S5)' },
};

/**
 * S3 (Facets v2, ADR 0054): what CU's notes asked of the facet panel, as checks of one value in
 * one facet of a search. `more`: the value is read in the "more" dialog with this typed in its
 * filter box (GET /search/facets/{facet}), not in the panel (GET /search, the site's first page).
 */
export interface FacetCheck {
  readonly id: string;
  readonly q: string;
  readonly filters?: Readonly<Record<string, readonly string[]>>;
  readonly facet: 'place' | 'subject' | 'type';
  readonly value: string;
  readonly more?: string;
}

/** Sarah: "Pike's Peak does not show up as a keyword in any of the filters" (§2.7). */
const PIKES_PEAK_PLACE = KIT.filter((query) => /pike/i.test(query.q)).map((query): FacetCheck => ({
  id: `place:${query.id}`,
  q: query.q,
  ...(query.subject !== undefined ? { filters: { subject: [query.subject] } } : {}),
  facet: 'place',
  value: 'Pikes Peak (Colo.)',
}));

export const FACET_CHECKS: readonly FacetCheck[] = [
  ...PIKES_PEAK_PLACE,
  // Sarah: "reduce my results to audio or video only" (§2.8): one click each in Type, ORed.
  { id: 'type:audio', q: '', facet: 'type', value: 'Audio' },
  { id: 'type:video', q: '', facet: 'type', value: 'Video' },
  {
    id: 'type:audio-or-video',
    q: '',
    filters: { type: ['Audio', 'Video'] },
    facet: 'type',
    value: 'Video',
  },
  // Emma: on Folk and on Music, Folk (Music) is not listed (§2.7).
  { id: 'subject:folk', q: 'Folk', facet: 'subject', value: 'Folk (Music)' },
  { id: 'subject:music', q: 'Music', facet: 'subject', value: 'Folk (Music)' },
  { id: 'subject:music-more', q: 'Music', facet: 'subject', value: 'Folk (Music)', more: 'folk' },
];

/** The values a check reads: the panel's facet at the site's facet limit, or a dialog page. */
export const FACET_PANEL_LIMIT = 30;
/** The panel shows this many values of a facet before "more" (FacetPanel's SHOWN). */
export const FACET_SHOWN = 6;

export function facetCheckPath(check: FacetCheck): string {
  const params = new URLSearchParams();
  if (check.q !== '') params.set('q', check.q);
  for (const [facet, values] of Object.entries(check.filters ?? {})) {
    for (const value of values) params.append(`f.${facet}`, value);
  }
  if (check.more !== undefined) {
    params.set('prefix', check.more);
    return `/search/facets/${check.facet}?${params.toString()}`;
  }
  params.set('limit', '1');
  params.set('facetLimit', String(FACET_PANEL_LIMIT));
  return `/search?${params.toString()}`;
}

export interface FacetMeasure {
  /** The value's position among those listed (1 is first; the panel shows FACET_SHOWN); null if absent. */
  readonly position: number | null;
  readonly count: number | null;
  /** The search's total (GET /search), or the dialog's number of values. */
  readonly total: number;
}

type FacetValues = readonly { readonly value: string; readonly count: number }[];

/** A check measured from its response: `facets[facet]` of a search, or `values` of a dialog. */
export function measureFacet(
  check: FacetCheck,
  body: {
    readonly total: number;
    readonly facets?: Readonly<Record<string, FacetValues | undefined>>;
    readonly values?: FacetValues;
  },
): FacetMeasure {
  const values = (check.more !== undefined ? body.values : body.facets?.[check.facet]) ?? [];
  const at = values.findIndex((v) => v.value.toLowerCase() === check.value.toLowerCase());
  return {
    position: at < 0 ? null : at + 1,
    count: at < 0 ? null : (values[at]?.count ?? null),
    total: body.total,
  };
}

/**
 * The fixture's facet checks after S3: Pikes Peak (Colo.), PHC-0002's geographic heading, in
 * Place among the values shown for every Pikes Peak search that finds that record by keyword
 * (#2 after Garden of the Gods (Colo.), its other place, A to Z; #4 on OR, after Wilson Peak and
 * its neighbours). The others find no record with a place: AND "Summit" and "Photoprint of
 * Pike's Peak" find the SAAM print, whose "Pikes Peak" is a topic (Subject), and
 * Mountains--Colorado finds no record. Audio (2 recordings) and Video (3 films) are one click
 * each, and both at once give the 5. Folk (Music) is first in the dialog on Music with "folk"
 * typed, as it must be on demo, where it is #156 of Music's subjects. Before S3 there was no
 * Place or Type facet: places were subjects, and the panel's 30 subjects the only way to one.
 */
const placeShown = (total: number, position = 2): FacetMeasure => ({ position, count: 1, total });
const noPlace = (total: number): FacetMeasure => ({ position: null, count: null, total });

export const FACETS_EXPECTED: Readonly<Record<string, FacetMeasure>> = {
  'place:pikes-peak': placeShown(12),
  'place:pikes-peak-quoted': placeShown(12),
  'place:pikes-peak-apostrophe': placeShown(12),
  'place:pikes-peak-apostrophe-quoted': placeShown(12),
  'place:and-summit': noPlace(1),
  'place:minus-wilson': placeShown(12),
  'place:not-wilson': placeShown(12),
  'place:not-wilson-curly': placeShown(12),
  'place:or-wilson': placeShown(31, 4),
  'place:pikes': placeShown(18),
  'place:pikes-mountains-colorado': noPlace(0),
  'place:photographs': placeShown(1),
  'place:photographs-curly-quotes': placeShown(1),
  'place:photographs-curly-apostrophe': placeShown(1),
  'place:photoprint': noPlace(1),
  'type:audio': { position: 4, count: 2, total: 82 },
  'type:video': { position: 3, count: 3, total: 82 },
  // Counted as if no type were chosen (OR): Video still offers its 3 with Audio and Video on.
  'type:audio-or-video': { position: 3, count: 3, total: 5 },
  'subject:folk': { position: 1, count: 7, total: 12 },
  'subject:music': { position: 1, count: 7, total: 17 },
  'subject:music-more': { position: 1, count: 7, total: 1 },
};
