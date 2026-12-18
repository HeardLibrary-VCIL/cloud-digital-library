import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import { vectorLiteral } from './content-embeddings.js';
import { canvasSources } from './iiif.js';
import {
  exclusionsOf,
  highlightQueryOf,
  isPlainQuery,
  parseQuery,
  queryText,
  tsqueryOf,
} from './search-query.js';
import type { WorkBehavior, WorkType } from './schema.js';

/**
 * Public search (build plan §4, §6.6; ADR 0004, ADR 0021). `SearchPort` is what the Public API
 * calls; `postgresSearch` implements it on `work_documents` (weighted tsvector + GIN, facet
 * arrays, keyset cursors). An OpenSearch adapter fed from the outbox could replace it without
 * changing the API. Only public works (published and `visibility = 'public'`) are ever returned
 * or counted, and only published, public collections are named.
 */

/**
 * Facet fields, each backed by a `work_documents` array column (ADR 0054): `place` is the
 * geographic subjects, `subject` every other subject, `type` the record's resource types as
 * groups (`TYPE_GROUPS`). Several values of one facet are ANDed, except `type`'s, which are
 * ORed (audio or video).
 */
export const SEARCH_FACETS = [
  'subject',
  'place',
  'name',
  'genre',
  'language',
  'collection',
  'type',
] as const;
export type SearchFacet = (typeof SEARCH_FACETS)[number];

/**
 * The term facets whose values are grouped case-insensitively (`facet_key`, migration 0023): a
 * filter value selects every spelling of it, and a value is shown in its most common spelling.
 * They are also the facets whose values `facetValues` lists past the top ones (the "more" view).
 */
export const KEYED_FACETS = ['subject', 'place', 'name', 'genre'] as const;
export type KeyedFacet = (typeof KEYED_FACETS)[number];

export function isKeyedFacet(facet: string): facet is KeyedFacet {
  return (KEYED_FACETS as readonly string[]).includes(facet);
}

/** The Type facet's values (`type_group` in migration 0023, from MODS typeOfResource). */
export const TYPE_GROUPS = [
  'Image',
  'Audio',
  'Video',
  'Text',
  'Map',
  'Music score',
  'Object',
  'Mixed material',
  'Software',
] as const;
export type TypeGroup = (typeof TYPE_GROUPS)[number];

/**
 * `relevance`: ts_rank, best first. `title`: the primary title's browse key, A to Z. `date`:
 * earliest first by start year; `-date`: latest first by end year (both undated last, ties by
 * title). `recent`: most recently catalogued first (the work's creation time).
 */
export const SEARCH_SORTS = ['relevance', 'title', 'date', '-date', 'recent'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

export const MAX_SEARCH_PAGE_SIZE = 100;
export const DEFAULT_FACET_LIMIT = 20;
export const MAX_FACET_LIMIT = 100;
/** Works whose year range spans more decades than this are left out of the decade facet. */
export const MAX_DECADES_PER_WORK = 10;

/** Inclusive year range; a work matches when its own range overlaps it. */
export interface YearRange {
  readonly from: number;
  readonly to: number;
}

/**
 * Every given value must be present (facet drill-down narrows the result), except for `type`,
 * where any of them will do.
 */
export type SearchFilters = Readonly<Partial<Record<SearchFacet, readonly string[]>>> & {
  readonly year?: YearRange;
};

/** Keyset position after the last hit of a page: its sort key and id. */
export interface SearchPosition {
  /**
   * `ts_rank` as PostgreSQL prints the float4 (exact), the title browse key, a JSON array of
   * year key and title browse key (date sorts) or the creation time as PostgreSQL prints it.
   */
  readonly key: string;
  readonly id: string;
}

/**
 * The query as a content-embedding vector, for image matches (S14b, ADR 0041): its works join
 * the keyword matches, fused by reciprocal rank. Metadata is never embedded (project lead,
 * 2026-10-27): this only finds what the images show.
 */
export interface ImageQuery {
  /** The image rows the vector is compared with. */
  readonly model: ImageSearchModel;
  /** The query text's Nova MME vector (`IMAGE_RETRIEVAL`) at the model's dimension. */
  readonly vector: readonly number[];
  /** The cosine similarity an image needs to count as a match. */
  readonly floor: number;
}

/**
 * The image models search can compare with, by row key: their dimension and the search function
 * that uses their partial HNSW index (migrations 0013 and 0014).
 */
export const IMAGE_SEARCH_MODELS = {
  'nova-mme-1024': { dimension: 1024, matches: 'nearest_public_image_matches' },
  'nova-mme-3072': { dimension: 3072, matches: 'nearest_public_image_matches_3072' },
} as const;

export type ImageSearchModel = keyof typeof IMAGE_SEARCH_MODELS;

export function isImageSearchModel(key: string): key is ImageSearchModel {
  return Object.hasOwn(IMAGE_SEARCH_MODELS, key);
}

/**
 * The query as a text-retrieval vector, for what was said (the video demo plan §2.4): its
 * transcript windows' nearest join the matches as one more ranked list. Transcript text is
 * embedded at 1,024-d (project lead, 2026-11-20: "lets do the 1024 then for text to save space"),
 * so this is a second vector beside the image query's, compared only with transcript rows.
 */
export interface TranscriptQuery {
  /** The transcript rows the vector is compared with. */
  readonly model: TranscriptSearchModel;
  /** The query text's Nova MME vector (`TEXT_RETRIEVAL`) at the model's dimension. */
  readonly vector: readonly number[];
  /** The cosine similarity a window needs to count as a match. */
  readonly floor: number;
}

/**
 * The transcript models search can compare with, by row key: their dimension and the search
 * function that uses their partial HNSW index (migration 0020).
 */
export const TRANSCRIPT_SEARCH_MODELS = {
  'nova-mme-1024': { dimension: 1024, matches: 'nearest_public_transcript_matches_1024' },
} as const;

export type TranscriptSearchModel = keyof typeof TRANSCRIPT_SEARCH_MODELS;

export function isTranscriptSearchModel(key: string): key is TranscriptSearchModel {
  return Object.hasOwn(TRANSCRIPT_SEARCH_MODELS, key);
}

/**
 * Transcript windows each transcript list reads (by `ts_rank` or nearest first) before grouping
 * them by work: a long lecture has ~120, so one work alone cannot fill a list.
 */
export const TRANSCRIPT_MATCH_CANDIDATES = 400;
/** A hit lists at most this many of its matching moments, best first (`momentCount` has all). */
export const MAX_MATCHED_MOMENTS = 3;
/** A moment found by meaning, saying none of the query's words, opens this long before its window. */
export const MOMENT_PRE_ROLL_MS = 1000;
/**
 * A moment opens at the first word of the span of this length that says the most different
 * words of the query (`momentAnchorMs`): a phrase where it is said, not at an earlier lone word.
 */
export const MOMENT_CLUSTER_MS = 8000;

/** Images the nearest-neighbour search reads (all of a work's pages count) before grouping. */
export const IMAGE_MATCH_CANDIDATES = 200;
/** A hit lists at most this many of its matching images, nearest first (`imageCount` has all). */
export const MAX_MATCHED_IMAGES = 12;
/** Reciprocal rank fusion: a list's item at rank r adds 1 / (RRF_K + r) to the work's score. */
export const RRF_K = 60;

export interface SearchRequest {
  /**
   * The search box (`parseQuery`): words, "phrases", AND, OR, NOT, `-excluded`, groups, matched
   * as whole words (S4 of the search layer, ADR 0053: no prefix on the last word; suggestions
   * while typing come from `suggestHeadings`).
   */
  readonly q?: string | undefined;
  readonly filters?: SearchFilters | undefined;
  /** Defaults to `relevance` with a query and `title` without one. */
  readonly sort?: SearchSort | undefined;
  readonly after?: SearchPosition | undefined;
  readonly limit: number;
  readonly facetLimit?: number | undefined;
  /** Also match works by their images (only with `q`). */
  readonly image?: ImageQuery | undefined;
  /**
   * Also match works by the meaning of what is said in them (only with `q`). What is said is
   * always matched by keyword with `q`, vector or not.
   */
  readonly transcript?: TranscriptQuery | undefined;
  /**
   * Count the facets (default). `false` leaves every facet empty and counts only the total: for
   * as-you-type refreshes and later pages, which do not show them (ADR 0046).
   */
  readonly facets?: boolean | undefined;
}

export interface SearchCollection {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
}

export interface SearchHit {
  readonly id: string;
  readonly accessionNumber: string;
  readonly title: string | null;
  readonly workType: WorkType;
  readonly behavior: WorkBehavior | null;
  readonly yearStart: number | null;
  readonly yearEnd: number | null;
  readonly representativeFileSetId: string | null;
  readonly collections: SearchCollection[];
  /** The record's names (MODS `name/namePart`), in catalogued order, without repeats. */
  readonly creators: string[];
  /** The record's genres, in catalogued order, without repeats. */
  readonly genres: string[];
  /** A passage of the record's abstracts, with the words the query matched; null without one. */
  readonly snippet: Snippet | null;
  /**
   * The hit's rank within its band: ts_rank, or with transcript keyword matches the reciprocal
   * ranks of the keyword lists; in the `similar` band the reciprocal ranks of the image and
   * meaning lists. Null without a query.
   */
  readonly score: number | null;
  /**
   * `keyword`: the record or what is said matched the query's words; `similar`: only the
   * work's images look like the query or what is said means it (ADR 0052). Every keyword hit
   * comes before the first similar one. Null without a query.
   */
  readonly band: SearchBand | null;
  /**
   * Why the work matched, when the search matched images or transcripts too (by a query vector,
   * or by a keyword in what was said); null otherwise.
   */
  readonly match: SearchMatch | null;
}

export type SearchBand = 'keyword' | 'similar';

export interface SearchMatch {
  /** Rank among the keyword matches (1 is best); null when the record did not match. */
  readonly keyword: number | null;
  /** Rank among the image matches, by the work's nearest image; null when none matched. */
  readonly image: number | null;
  /** The work's image nearest to the query, when it matched by image. */
  readonly imageFileSetId: string | null;
  /** Its matching images, nearest first, at most MAX_MATCHED_IMAGES (project lead, 2026-10-28). */
  readonly images: ImageMatch[];
  /** How many of its images matched, listed or not. */
  readonly imageCount: number;
  /**
   * Rank among the works matched by what is said in them, by keyword or by meaning (the better
   * of the two, by the work's best window); null when no transcript of it matched.
   */
  readonly transcript: number | null;
  /** Its matching transcript windows, best first, at most MAX_MATCHED_MOMENTS. */
  readonly moments: TranscriptMoment[];
  /** How many of its transcript windows matched, listed or not. */
  readonly momentCount: number;
}

/** How a moment matched: a word of the query in it (`keyword`), or its meaning (`meaning`). */
export type MomentVia = 'keyword' | 'meaning';

/** A transcript window that matched the query, and where to open the player. */
export interface TranscriptMoment {
  /** The video or audio file set. */
  readonly fileSetId: string;
  /** Its canvas in the work's IIIF manifest (1 is the first); null if not a canvas. */
  readonly page: number | null;
  /**
   * Where to start playing, in milliseconds: the first word of the span of MOMENT_CLUSTER_MS
   * that says the most different words of the query (a match by meaning too, when it says any);
   * else the window's start for a keyword match, MOMENT_PRE_ROLL_MS before it for meaning.
   */
  readonly startMs: number;
  /** The window's end, in milliseconds. */
  readonly endMs: number;
  /** Up to 35 words of the window around the match (`…` where cut), with the matched words. */
  readonly text: string;
  readonly highlights: HighlightRange[];
  /** `keyword` and/or `meaning`, in that order. */
  readonly via: MomentVia[];
}

export interface ImageMatch {
  readonly fileSetId: string;
  /** Cosine similarity to the query, to three places. */
  readonly similarity: number;
  /** Its page in the work's IIIF manifest (1 is the first canvas); null if not a canvas. */
  readonly page: number | null;
}

/**
 * Whether the search matched by query vectors too (images, and the meaning of transcripts):
 * `on`; `off` without a query or a vector; `unavailable` when the query could not be embedded
 * (the port's caller says so).
 */
export type ContentSearchStatus = 'on' | 'off' | 'unavailable';

/** `[start, end)` in UTF-16 code units (JavaScript string indices) of a snippet's text. */
export interface HighlightRange {
  readonly start: number;
  readonly end: number;
}

export interface Snippet {
  /** Plain text; starts or ends with `…` where the passage was cut from a longer abstract. */
  readonly text: string;
  /** Matched words, in order and not overlapping; empty without a query or a match. */
  readonly highlights: HighlightRange[];
}

export interface FacetValue {
  /** What to pass back as the filter (a collection id, a decade `1890-1899`, a term). */
  readonly value: string;
  readonly label: string;
  readonly count: number;
}

export interface SearchResult {
  /**
   * The query as it was parsed (`queryText`): phrases in straight double quotes, operators in
   * capitals (`"Pike's Peak" NOT "Wilson Peak"`); null without one.
   */
  readonly query: string | null;
  readonly sort: SearchSort;
  /** Number of public works the query's words match (in records or in what is said). */
  readonly total: number;
  /**
   * Number of public works matched only by their images or by the meaning of what is said in
   * them (the `similar` band after the keyword hits); not in `total` or the facets. 0 without
   * query vectors.
   */
  readonly similarTotal: number;
  readonly hits: SearchHit[];
  /** Counts over the keyword matches: terms by count (then A to Z), decades in order. */
  readonly facets: Readonly<Record<SearchFacet | 'year', FacetValue[]>>;
  /** Position after the last hit when more follow, else null. */
  readonly next: SearchPosition | null;
  readonly contentSearch: ContentSearchStatus;
}

/** `facetValues`: A to Z by key, or most frequent first (then A to Z). */
export const FACET_VALUE_SORTS = ['count', 'alpha'] as const;
export type FacetValueSort = (typeof FACET_VALUE_SORTS)[number];

export const DEFAULT_FACET_VALUES_PAGE = 50;
export const MAX_FACET_VALUES_PAGE = 100;

/** Every value of one facet over a search's counted matches (the "more" view, ADR 0054). */
export interface FacetValuesRequest {
  readonly facet: KeyedFacet;
  readonly q?: string | undefined;
  readonly filters?: SearchFilters | undefined;
  /**
   * Only values with a word that begins with each word of this, in order ("folk mu" lists
   * "Folk (Music)", "mu" lists "Folk (Music)" and "Music"); case and punctuation are ignored.
   */
  readonly prefix?: string | undefined;
  readonly sort?: FacetValueSort | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

export interface FacetValuesResult {
  readonly values: FacetValue[];
  /** Values of the facet (that the prefix leaves) over the matches. */
  readonly total: number;
  /** Offset of the next page, or null on the last. */
  readonly next: number | null;
}

export interface SearchPort {
  search(request: SearchRequest): Promise<SearchResult>;
  facetValues(request: FacetValuesRequest): Promise<FacetValuesResult>;
}

const FILTER_COLUMNS: Readonly<Record<SearchFacet, SQL>> = {
  subject: sql.raw('d.facet_subjects'),
  place: sql.raw('d.facet_places'),
  name: sql.raw('d.facet_names'),
  genre: sql.raw('d.facet_genres'),
  language: sql.raw('d.facet_languages'),
  collection: sql.raw('d.facet_collections'),
  type: sql.raw('d.facet_types'),
};

/** Collections a document names that are (still) published and public, fresh at read time. */
export const publicCollectionsJson = (ids: SQL): SQL => sql`(
  select coalesce(
    json_agg(json_build_object('id', col.id, 'slug', col.slug, 'title', col.title) order by col.title, col.id),
    '[]'::json
  )
  from collections as col
  where col.id::text = any (${ids}) and col.published and col.visibility = 'public'
)`;

/**
 * The filters as conditions on documents `d`; `type: false` leaves the type filter out (for the
 * Type facet's own counts, which an OR facet counts as if none of its values were chosen).
 */
function filterConditions(filters: SearchFilters, options: { type?: boolean } = {}): SQL[] {
  const conditions: SQL[] = [];
  for (const facet of SEARCH_FACETS) {
    const values = filters[facet];
    if (values === undefined || values.length === 0) continue;
    if (facet === 'type' && options.type === false) continue;
    // Scalar parameters (the Data API binds no arrays); `@>` and `&&` use the column's GIN
    // index (facet_key of a parameter is folded to a constant before planning).
    const list = sql.join(
      values.map((value) => (isKeyedFacet(facet) ? sql`facet_key(${value})` : sql`${value}`)),
      sql`, `,
    );
    conditions.push(
      sql`${FILTER_COLUMNS[facet]} ${facet === 'type' ? sql`&&` : sql`@>`} array[${list}]::text[]`,
    );
  }
  if (filters.year !== undefined) {
    conditions.push(yearOverlap(sql.raw('d.year_start'), sql.raw('d.year_end'), filters.year));
  }
  return conditions;
}

/**
 * The year columns overlap `range`. A null end is open; a work without any year never matches
 * a year filter.
 */
export function yearOverlap(start: SQL, end: SQL, range: YearRange): SQL {
  return sql`((${start} is not null or ${end} is not null)
    and coalesce(${start}, ${range.to}) <= ${range.to}
    and coalesce(${end}, ${range.from}) >= ${range.from})`;
}

/** A decade's facet value and label: `1890-1899` (`1890s`), `-3650--3641` (`3650–3641 BCE`). */
const decadeValue = (decade: SQL): SQL =>
  sql`(${decade} * 10)::text || '-' || (${decade} * 10 + 9)::text`;
const decadeLabel = (decade: SQL): SQL => sql`case when ${decade} < 0
  then (-${decade} * 10)::text || '–' || (-${decade} * 10 - 9)::text || ' BCE'
  else (${decade} * 10)::text || 's'
end`;

/** The decades a document `m` counts in: none when undated or spanning too many. */
const decadesOf = sql`generate_series(floor(m.year_start / 10.0)::int, floor(m.year_end / 10.0)::int) as decade
  where m.year_start is not null and m.year_end is not null
    and floor(m.year_end / 10.0) - floor(m.year_start / 10.0) < ${MAX_DECADES_PER_WORK}`;

/**
 * Decade counts (`FacetValue`s in order) over a `matches` CTE with `year_start` and `year_end`:
 * `1890-1899` (`1890s`), and BCE decades `-3650--3641` (`3650–3641 BCE`).
 */
export const decadeFacet = sql`(
  select coalesce(json_agg(json_build_object('value', f.value, 'label', f.label, 'count', f.n) order by f.decade), '[]'::json)
  from (
    select decade, ${decadeValue(sql.raw('decade'))} as value, ${decadeLabel(sql.raw('decade'))} as label, count(*) as n
    from matches as m
    cross join ${decadesOf}
    group by decade
  ) as f
)`;

/**
 * A document `m`'s values of one term facet as `(value, label)`: the keys of a keyed facet with
 * the record's spelling of each (a document an older analyzer built has no labels: its value),
 * otherwise each value as its own label (collections are named at read time).
 */
export function facetTerms(facet: SearchFacet, alias = 'm'): string {
  const column = `${alias}.facet_${facet}s`;
  if (isKeyedFacet(facet)) {
    return `select v.value, coalesce(v.label, v.value) as label from unnest(${column}, ${alias}.facet_${facet}_labels) as v(value, label)`;
  }
  const label = facet === 'collection' ? 'null::text' : 'v.value';
  return `select v.value, ${label} as label from unnest(${column}) as v(value)`;
}

/** A document `m`'s term facet values, each with its facet's number (1-based in `SEARCH_FACETS`). */
const termValues = sql.raw(`lateral (
  ${SEARCH_FACETS.map((facet, i) => `select ${String(i + 1)} as facet, t.value, t.label from (${facetTerms(facet)}) as t`).join('\n  union all ')}
)`);
const termName = sql.raw(`(array[${SEARCH_FACETS.map((f) => `'${f}'`).join(', ')}])[g.facet]`);

/**
 * (facet, value, label, count) rows of the documents `m` of `from` (and `where`): one `total`,
 * every term facet value (its key, with the spelling most of its documents use, ties A to Z),
 * and each decade (as its number, `189` for the 1890s); with `scope`, per scope as well. Term
 * values are counted in one pass and decades from each distinct span of decades, which on demo
 * at 200k works took two thirds of the time of a pass per facet over text keys (ADR 0046).
 */
export function facetCountRows(options: {
  readonly from: SQL;
  readonly where?: SQL | undefined;
  readonly scope?: SQL | undefined;
}): SQL {
  const { from, scope } = options;
  const where = options.where !== undefined ? sql` where ${options.where}` : sql``;
  const and = options.where !== undefined ? sql` and ${options.where}` : sql``;
  const column = scope !== undefined ? sql`${scope} as scope, ` : sql``;
  const by = scope !== undefined ? sql`${scope}, ` : sql``;
  const spanScope = scope !== undefined ? sql`y.scope, ` : sql``;
  const spellingScope = scope !== undefined ? sql`g.scope, ` : sql``;
  return sql`select ${spellingScope}${termName} as facet, g.value,
      (array_agg(g.label order by g.n desc, g.label))[1] as label, sum(g.n)::int as count
    from (
      select ${column}f.facet, f.value, f.label, count(*) as n
      from ${from} cross join ${termValues} as f${where}
      group by ${by}f.facet, f.value, f.label
    ) as g
    group by ${spellingScope}g.facet, g.value
    union all
    select ${column}'total', '', null::text, count(*)::int from ${from}${where}${scope !== undefined ? sql` group by ${scope}` : sql``}
    union all
    select ${spanScope}'year', decade::text, null::text, sum(y.count)::int
    from (
      select ${column}floor(m.year_start / 10.0)::int as first_decade, floor(m.year_end / 10.0)::int as last_decade,
        count(*) as count
      from ${from}
      where m.year_start is not null and m.year_end is not null
        and floor(m.year_end / 10.0) - floor(m.year_start / 10.0) < ${MAX_DECADES_PER_WORK}${and}
      group by ${by}first_decade, last_decade
    ) as y
    cross join generate_series(y.first_decade, y.last_decade) as decade
    group by ${spanScope}decade`;
}

/**
 * (facet, value, count) rows of `source` (aliased `m`), for `countsJson`. `banded`: only its
 * keyword band (0) is counted, and the works of band 1 as one `similar` row (ADR 0052).
 */
function liveCounts(source: SQL, facets: boolean, banded: boolean): SQL {
  const keyword = banded ? sql`m.band = 0` : undefined;
  const similar = banded
    ? sql` union all select 'similar'::text, ''::text, null::text, count(*)::int from ${source} where m.band = 1`
    : sql``;
  if (!facets) {
    return sql`select 'total'::text as facet, ''::text as value, null::text as label, count(*)::int as count from ${source}${keyword !== undefined ? sql` where ${keyword}` : sql``}${similar}`;
  }
  return sql`${facetCountRows({ from: source, where: keyword })}${similar}`;
}

/**
 * A term facet's top `limit` values from `counts` (`source`), most frequent first, then A to Z
 * by key; each is shown, and passed back, in its most common spelling.
 */
function termFacetJson(
  facet: Exclude<SearchFacet, 'collection'>,
  limit: number,
  source: SQL = sql`counts`,
): SQL {
  return sql`(
    select coalesce(json_agg(json_build_object('value', f.label, 'label', f.label, 'count', f.count) order by f.count desc, f.value), '[]'::json)
    from (
      select c.value, coalesce(c.label, c.value) as label, c.count from ${source} as c where c.facet = ${facet}
      order by c.count desc, c.value
      limit ${limit}
    ) as f
  )`;
}

/** The collection facet from `counts`: published, public collections only, titled now. */
function collectionFacetJson(limit: number): SQL {
  return sql`(
    select coalesce(json_agg(json_build_object('value', f.value, 'label', f.label, 'count', f.count) order by f.count desc, f.label, f.value), '[]'::json)
    from (
      select col.id::text as value, col.title as label, c.count
      from counts as c
      join collections as col on col.id::text = c.value and col.published and col.visibility = 'public'
      where c.facet = 'collection'
      order by c.count desc, col.title, col.id
      limit ${limit}
    ) as f
  )`;
}

/** Every decade in `counts`, in order. */
const decadeFacetJson = sql`(
  select coalesce(json_agg(json_build_object('value', ${decadeValue(sql.raw('f.decade'))}, 'label', ${decadeLabel(sql.raw('f.decade'))}, 'count', f.count) order by f.decade), '[]'::json)
  from (select c.value::int as decade, c.count from counts as c where c.facet = 'year') as f
)`;

/**
 * The facets of a search from its `counts` rows (`SearchResult.facets`); the Type facet from
 * `typeCounts` when given (the counts without the type filter, which an OR facet shows).
 */
function countsJson(limit: number, typeCounts?: SQL): SQL {
  return sql`json_build_object(
    'subject', ${termFacetJson('subject', limit)},
    'place', ${termFacetJson('place', limit)},
    'name', ${termFacetJson('name', limit)},
    'genre', ${termFacetJson('genre', limit)},
    'language', ${termFacetJson('language', limit)},
    'collection', ${collectionFacetJson(limit)},
    'type', ${termFacetJson('type', TYPE_GROUPS.length, typeCounts)},
    'year', ${decadeFacetJson}
  )`;
}

/** The facets of a search that counts none. */
const NO_FACETS = sql.raw(
  `json_build_object(${[...SEARCH_FACETS, 'year'].map((f) => `'${f}', '[]'::json`).join(', ')})`,
);

/**
 * The browse scope a request's counts can come from (ADR 0046): `''` for every public work,
 * a collection id for one collection's, when there is no query and no other filter.
 */
export function browseScopeOf(request: Pick<SearchRequest, 'q' | 'filters'>): string | undefined {
  if ((request.q?.trim() ?? '') !== '') return undefined;
  const filters = request.filters ?? {};
  if (filters.year !== undefined) return undefined;
  const collections = filters.collection ?? [];
  for (const facet of SEARCH_FACETS) {
    if (facet !== 'collection' && (filters[facet]?.length ?? 0) > 0) return undefined;
  }
  if (collections.length > 1) return undefined;
  return collections[0] ?? '';
}

/** `ts_headline`'s pick of the abstracts, with the matched words between the two marks. */
interface RawSnippet {
  readonly marked: string;
  /** The passage leaves out text before or after it. */
  readonly cutStart: boolean;
  readonly cutEnd: boolean;
}

/** A moment as the statement returns it, before its quote is read. */
interface RawMoment {
  readonly fileSetId: string;
  readonly page: number | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly quote: RawSnippet | null;
  readonly keyword: boolean;
  readonly meaning: boolean;
}

type RawMatch = Omit<SearchMatch, 'moments'> & { readonly moments: RawMoment[] };

interface RawResult {
  readonly total: number;
  readonly similarTotal: number;
  /** Each hit with its keyset sort key. */
  readonly hits: {
    readonly hit: Omit<SearchHit, 'snippet' | 'match'> & {
      readonly snippet: RawSnippet | null;
      readonly match: RawMatch | null;
    };
    readonly key: string;
  }[];
  readonly facets: Record<SearchFacet | 'year', FacetValue[]>;
}

/**
 * Private-use characters that mark a match in `ts_headline` output; they are removed from the
 * abstracts first, so every mark in the output is one `ts_headline` put there.
 */
const MARK_START = '\uE000';
const MARK_END = '\uE001';
const ELLIPSIS = '…';

/** Up to 35 words around the best match (the first words without one). */
const HEADLINE_OPTIONS = `StartSel=${MARK_START}, StopSel=${MARK_END}, MaxWords=35, MinWords=15`;

/** A `text[]` without empty values and repeats, first occurrence first, as JSON. */
const distinctJson = (values: SQL): SQL => sql`(
  select coalesce(json_agg(v.value order by v.first), '[]'::json)
  from (
    select t.value, min(t.position) as first
    from unnest(${values}) with ordinality as t(value, position)
    where t.value <> ''
    group by t.value
  ) as v
)`;

/**
 * `ts_headline`'s pick of `source` (text without the marks) for `tsq` (`query.hl`, every word the
 * query asks for, by default), as a `RawSnippet`; null when `source` is empty.
 */
const headlineJson = (source: SQL, tsq: SQL = sql`query.hl`): SQL => sql`(
  select case when s.source = '' then null else json_build_object(
    'marked', s.marked,
    'cutStart', s.at > 1,
    'cutEnd', s.at > 0 and s.at + length(s.plain) <= length(s.source)
  ) end
  from (
    select h.source, h.marked, p.plain, strpos(h.source, p.plain) as at
    from (
      select a.source, ts_headline('cdl_english', a.source, ${tsq}, ${HEADLINE_OPTIONS}) as marked
      from (select ${source} as source) as a
    ) as h
    cross join lateral (select translate(h.marked, ${MARK_START + MARK_END}, '') as plain) as p
  ) as s
)`;

/** Text without the private-use marks, so every mark in a headline is one ts_headline put there. */
const unmarked = (text: SQL): SQL => sql`translate(${text}, ${MARK_START + MARK_END}, '')`;

/** The snippet of document `d` for `query.hl`, as a `RawSnippet` (null without an abstract). */
const snippetJson = headlineJson(
  unmarked(sql`array_to_string(mods_strings(d.doc #> '{mods,abstract}'), ' ')`),
);

/** Lowercase letters and digits of a word, to compare a marked word with a transcript's. */
const wordKey = (word: SQL): SQL => sql`lower(regexp_replace(${word}, '[^[:alnum:]]+', '', 'g'))`;

/**
 * Where to open transcript window `c` (ms), or null when it says none of the query's words
 * (`query.thl`): `ts_headline` marks every word of the query wherever it is said, even in a
 * window matched only by meaning; the words before a mark give its position in `c.words`
 * (`[startMs, endMs, word, confidence]`), checked by the word itself (the mark may be a part of
 * a hyphenated word, `self-government`); when the text and the words do not line up, the
 * nearest word spelled as the marked one. Of the marked words, the first of the span of
 * MOMENT_CLUSTER_MS that says the most different ones: "rejected for bad teeth" opens at
 * "rejected", not at an earlier "teeth"; the earliest of equals.
 */
const momentAnchorMs = sql`(
  with marks as (
    select coalesce(
      (
        select (w.value ->> 0)::int
        from jsonb_array_elements(c.words) with ordinality as w(value, n)
        where w.n = t.n and strpos(${wordKey(sql`w.value ->> 2`)}, t.word) > 0
      ),
      (
        select (w.value ->> 0)::int
        from jsonb_array_elements(c.words) with ordinality as w(value, n)
        where strpos(${wordKey(sql`w.value ->> 2`)}, t.word) > 0
        order by ${wordKey(sql`w.value ->> 2`)} = t.word desc, abs(w.n - t.n), w.n
        limit 1
      )
    ) as ms, t.word
    from (
      select s.n,
        ${wordKey(sql`split_part(substr(s.token, strpos(s.token, ${MARK_START}) + 1), ${MARK_END}, 1)`)} as word
      from regexp_split_to_table(
        ltrim(ts_headline('cdl_english', ${unmarked(sql`c.text`)}, query.thl,
          ${`StartSel=${MARK_START}, StopSel=${MARK_END}, HighlightAll=true`})),
        '[[:space:]]+'
      ) with ordinality as s(token, n)
      where strpos(s.token, ${MARK_START}) > 0
    ) as t
    where t.word <> ''
  )
  select m.ms
  from marks as m
  where m.ms is not null
  order by (
    select count(distinct o.word) from marks as o
    where o.ms between m.ms and m.ms + ${MOMENT_CLUSTER_MS}
  ) desc, m.ms
  limit 1
)`;

/** Plain text and highlight ranges of a marked headline, with `…` where it was cut. */
export function snippetOf(raw: RawSnippet): Snippet {
  let text = raw.cutStart ? ELLIPSIS : '';
  const highlights: HighlightRange[] = [];
  let start: number | undefined;
  for (const char of raw.marked) {
    if (char === MARK_START) {
      start = text.length;
    } else if (char === MARK_END) {
      if (start !== undefined && text.length > start) highlights.push({ start, end: text.length });
      start = undefined;
    } else {
      text += char;
    }
  }
  if (raw.cutEnd) text += ELLIPSIS;
  return { text, highlights };
}

/** Parses a json column: PGlite returns objects, the Data API returns text. */
export function jsonValue(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Year keys of the date sorts, both ascending: undated works (no year at all) come last. */
const UNDATED = sql.raw('2147483647');

/** Columns (and joins) that `matches` adds for a sort. */
const sortColumns: Readonly<Record<SearchSort, { readonly columns: SQL; readonly joins: SQL }>> = {
  relevance: { columns: sql``, joins: sql`` },
  title: { columns: sql``, joins: sql`` },
  date: {
    columns: sql`, coalesce(d.year_start, d.year_end, ${UNDATED}) as year_key`,
    joins: sql``,
  },
  '-date': {
    columns: sql`, coalesce(-d.year_end, -d.year_start, ${UNDATED}) as year_key`,
    joins: sql``,
  },
  recent: {
    columns: sql`, w.created_at`,
    joins: sql` join works as w on w.id = d.work_id`,
  },
};

/**
 * The page order of a sort over `matches` (as `m`), its keyset key, and the rows after `after`.
 * `banded`: a search with query vectors lists its keyword matches first and the works matched
 * only by image or by meaning after them (`m.band` 0 and 1, ADR 0052), each band in the sort's
 * order; relevance ranks keyword matches by their keyword rank, the image or meaning rank
 * (`m.tie`) only breaking ties. Its keys are JSON arrays that begin with the band.
 */
function sortOf(
  sort: SearchSort,
  after: SearchPosition | undefined,
  banded: boolean,
): { readonly order: SQL; readonly key: SQL; readonly keyset: SQL } {
  if (banded) return bandedSortOf(sort, after);
  switch (sort) {
    case 'relevance':
      return {
        order: sql`m.rank desc, m.work_id`,
        key: sql`m.rank::text`,
        keyset: after
          ? sql`(m.rank < ${after.key}::real or (m.rank = ${after.key}::real and m.work_id > ${after.id}::uuid))`
          : sql`true`,
      };
    case 'title':
      return {
        order: sql`m.title_sort, m.work_id`,
        key: sql`m.title_sort`,
        keyset: after
          ? sql`(m.title_sort, m.work_id) > (${after.key}, ${after.id}::uuid)`
          : sql`true`,
      };
    case 'date':
    case '-date':
      return {
        order: sql`m.year_key, m.title_sort, m.work_id`,
        key: sql`json_build_array(m.year_key, m.title_sort)::text`,
        keyset: after
          ? sql`(m.year_key, m.title_sort, m.work_id) > (
              (${after.key}::json ->> 0)::int, ${after.key}::json ->> 1, ${after.id}::uuid)`
          : sql`true`,
      };
    case 'recent':
      return {
        order: sql`m.created_at desc, m.work_id desc`,
        key: sql`m.created_at::text`,
        keyset: after
          ? sql`(m.created_at, m.work_id) < (${after.key}::timestamptz, ${after.id}::uuid)`
          : sql`true`,
      };
  }
}

/** `sortOf` for a search with bands. */
function bandedSortOf(
  sort: SearchSort,
  after: SearchPosition | undefined,
): { readonly order: SQL; readonly key: SQL; readonly keyset: SQL } {
  const k = (n: number) => sql`(${after?.key ?? null}::json ->> ${sql.raw(String(n))})`;
  const id = sql`${after?.id ?? null}::uuid`;
  switch (sort) {
    case 'relevance':
      return {
        order: sql`m.band, m.rank desc, m.tie, m.work_id`,
        key: sql`json_build_array(m.band, m.rank, m.tie)::text`,
        keyset: after
          ? sql`(m.band, -m.rank, m.tie, m.work_id) > (${k(0)}::int, -(${k(1)}::real), ${k(2)}::bigint, ${id})`
          : sql`true`,
      };
    case 'title':
      return {
        order: sql`m.band, m.title_sort, m.work_id`,
        key: sql`json_build_array(m.band, m.title_sort)::text`,
        keyset: after
          ? sql`(m.band, m.title_sort, m.work_id) > (${k(0)}::int, ${k(1)}, ${id})`
          : sql`true`,
      };
    case 'date':
    case '-date':
      return {
        order: sql`m.band, m.year_key, m.title_sort, m.work_id`,
        key: sql`json_build_array(m.band, m.year_key, m.title_sort)::text`,
        keyset: after
          ? sql`(m.band, m.year_key, m.title_sort, m.work_id) > (${k(0)}::int, ${k(1)}::int, ${k(2)}, ${id})`
          : sql`true`,
      };
    case 'recent':
      return {
        order: sql`m.band, m.created_at desc, m.work_id desc`,
        key: sql`json_build_array(m.band, m.created_at::text)::text`,
        keyset: after
          ? sql`(m.band > ${k(0)}::int or (m.band = ${k(0)}::int
              and (m.created_at, m.work_id) < (${k(1)}::timestamptz, ${id})))`
          : sql`true`,
      };
  }
}

/**
 * Search matches whole words (S4, ADR 0053): `wonder` no longer finds "wonderland", nor `cat`
 * "catalogue". Only the staff works list keeps the last word as a prefix (`searchQuery`).
 */
const WHOLE_WORDS = { prefix: false } as const;

/** The facet columns of a document `d` that counting reads (`termValues`). */
const FACET_COLUMNS = sql.raw(
  [
    'd.facet_subjects',
    'd.facet_subject_labels',
    'd.facet_places',
    'd.facet_place_labels',
    'd.facet_names',
    'd.facet_name_labels',
    'd.facet_genres',
    'd.facet_genre_labels',
    'd.facet_languages',
    'd.facet_collections',
    'd.facet_types',
  ].join(', '),
);

/** The `query` CTE of a parsed query: the tsqueries of records and transcripts, highlights. */
function queryCte(parsed: ReturnType<typeof parseQuery>): SQL {
  return sql`query as (
      select ${tsqueryOf(parsed, WHOLE_WORDS)} as tsq,
        ${tsqueryOf(parsed, { ...WHOLE_WORDS, spoken: true })} as ttsq,
        ${highlightQueryOf(parsed, WHOLE_WORDS)} as hl,
        ${highlightQueryOf(parsed, { ...WHOLE_WORDS, spoken: true })} as thl
    )`;
}

/**
 * Conditions on a transcript window `c` of document `d` matched by keyword: public, `filters`,
 * and the query's exclusions in its record too ("lion -wizard" must not bring back the Wizard
 * of Oz by its soundtrack).
 */
function transcriptConditions(filters: SQL[], excludedQuery: SQL | undefined): SQL[] {
  return [
    sql`c.transcript_id is not null`,
    sql`c.search @@ query.ttsq`,
    sql`d.is_public`,
    ...filters,
    ...(excludedQuery !== undefined ? [sql`not d.search @@ ${excludedQuery}`] : []),
  ];
}

/** The transcript windows matched by keyword that a search reads, best first (`tlexc`). */
function transcriptCandidates(where: SQL[]): SQL {
  return sql`select c.id as chunk_id, c.work_id, c.file_set_id,
        ts_rank(c.search, query.ttsq, 1) + ts_rank(c.search, query.tsq, 1) as score
      from content_chunks as c
      join work_documents as d on d.work_id = c.work_id
      cross join query
      where ${sql.join(where, sql` and `)}
      order by score desc, c.id
      limit ${TRANSCRIPT_MATCH_CANDIDATES}`;
}

/**
 * The ids of the works a search counts (its keyword band, ADR 0052) under `filters`
 * (conditions on `d`): the public documents the query's words match, and the works of the
 * transcript windows they match as the search reads them; without a query every public
 * document. Needs the `query` CTE.
 */
function keywordWorkIds(hasQuery: boolean, filters: SQL[], excludedQuery: SQL | undefined): SQL {
  const records = sql`select d.work_id from work_documents as d cross join query
        where ${sql.join([sql`d.is_public`, ...filters, ...(hasQuery ? [sql`d.search @@ query.tsq`] : [])], sql` and `)}`;
  if (!hasQuery) return records;
  return sql`${records}
        union
        select t.work_id from (${transcriptCandidates(transcriptConditions(filters, excludedQuery))}) as t`;
}

/**
 * Runs one search as a single SQL statement (one Data API round trip): the matches are
 * computed once, then the page, the total and every facet are read from them.
 */
export async function searchWorks(db: Executor, request: SearchRequest): Promise<SearchResult> {
  const q = request.q?.trim() ?? '';
  const hasQuery = q !== '';
  const sort: SearchSort = request.sort ?? (hasQuery ? 'relevance' : 'title');
  const limit = Math.min(Math.max(request.limit, 1), MAX_SEARCH_PAGE_SIZE);
  const facetLimit = Math.min(
    Math.max(request.facetLimit ?? DEFAULT_FACET_LIMIT, 1),
    MAX_FACET_LIMIT,
  );

  // Only a search of plain words also matches by image and by meaning (ADR 0052): a phrase or an
  // operator asks for records that say exactly that.
  const parsed = parseQuery(q);
  const plain = hasQuery && isPlainQuery(parsed);
  const image = plain ? request.image : undefined;
  const imageModel = image !== undefined ? IMAGE_SEARCH_MODELS[image.model] : undefined;
  if (image !== undefined && image.vector.length !== imageModel?.dimension) {
    throw new Error(`a ${image.model} query needs ${String(imageModel?.dimension)} dimensions`);
  }
  const transcript = plain ? request.transcript : undefined;
  const transcriptModel =
    transcript !== undefined ? TRANSCRIPT_SEARCH_MODELS[transcript.model] : undefined;
  if (transcript !== undefined && transcript.vector.length !== transcriptModel?.dimension) {
    throw new Error(
      `a ${transcript.model} query needs ${String(transcriptModel?.dimension)} dimensions`,
    );
  }
  const vectors = image !== undefined || transcript !== undefined;
  const filters = request.filters ?? {};
  const where = [sql`d.is_public`, ...filterConditions(filters)];
  if (hasQuery) where.push(sql`d.search @@ query.tsq`);
  const rank = hasQuery
    ? // Normalization 1 divides by 1 + log(document length): long records do not win by
      // repeating a word.
      sql`ts_rank(d.search, query.tsq, 1)`
    : sql`0::real`;

  const { order, key, keyset } = sortOf(sort, request.after, vectors);
  const extra = sortColumns[sort];

  const withFacets = request.facets ?? true;
  // Without a query the counts can come from the browse facets (ADR 0046), when their scope has
  // been counted; otherwise, and with a query, from the matches, in one pass.
  const scope = !vectors ? browseScopeOf(request) : undefined;
  const live = liveCounts(sql`matches as m`, withFacets, hasQuery);
  const counts =
    scope === undefined
      ? sql`counts as materialized (${live})`
      : sql`browse as (select 1 from browse_facets where scope = ${scope}),
    counts as materialized (
      select c.facet, c.value, c.label, c.count from browse_facet_counts as c
      where c.scope = ${scope} and exists (select 1 from browse)${withFacets ? sql`` : sql` and c.facet = 'total'`}
      union all
      select l.facet, l.value, l.label, l.count from (${live}) as l where not exists (select 1 from browse)
    )`;

  const documentColumns = sql`d.work_id, d.title_sort, d.year_start, d.year_end, ${FACET_COLUMNS}`;
  // A transcript matched by keyword honours the query's exclusions in its record too: "lion
  // -wizard" must not bring back the Wizard of Oz by its soundtrack. (Image and meaning matches
  // come only with plain words, which exclude nothing.)
  const exclusions = exclusionsOf(parsed);
  const excludedQuery = exclusions !== null ? tsqueryOf(exclusions, { prefix: false }) : undefined;
  const K = sql.raw(String(RRF_K));
  const rrf = (r: SQL): SQL => sql`coalesce(1.0 / (${K} + ${r}), 0)`;

  // With a query: the keyword matches of the records (`lex`) and of what is said (`tlex`), and
  // with query vectors the image (`vis`) and transcript (`tvec`) matches, each ranked. The
  // fusion policy (ADR 0052, superseding ADR 0041's one list): band 0 holds the keyword matches,
  // ranked by keyword (the record's ts_rank, or with transcript keyword matches the reciprocal
  // ranks of the two keyword lists), an image or meaning rank only breaking ties (`tie`); band 1
  // holds the works matched only by image or meaning, by the reciprocal ranks of those lists.
  // Only band 0 is counted in `total` and the facets; band 1 is `similar`. The image and
  // transcript functions apply the same visibility and filters (0015, 0020). Each transcript
  // list reads windows and ranks works by their best one. A keyword search that matches no
  // transcript keeps the record's ts_rank and no `match`, exactly as before (`mode.fused`).
  const imageLists =
    image === undefined
      ? sql``
      : sql`img as materialized (
      select v.work_id, v.file_set_id, v.distance
      from ${sql.raw(imageModel?.matches ?? '')}(
        ${vectorLiteral(image.vector)}::halfvec(${sql.raw(String(imageModel?.dimension))}),
        ${IMAGE_MATCH_CANDIDATES}, ${JSON.stringify(filters)}::jsonb) as v
      where v.distance <= ${1 - image.floor}::double precision
    ),
    vis as materialized (
      select i.work_id, count(*) as image_count,
        row_number() over (order by min(i.distance), i.work_id) as r
      from img as i
      group by i.work_id
    ),`;
  const transcriptWhere = transcriptConditions(filterConditions(filters), excludedQuery);
  const transcriptVectorLists =
    transcript === undefined
      ? sql``
      : sql`tvecc as materialized (
      select v.work_id, v.file_set_id, v.chunk_id, v.distance
      from ${sql.raw(transcriptModel?.matches ?? '')}(
        ${vectorLiteral(transcript.vector)}::halfvec(${sql.raw(String(transcriptModel?.dimension))}),
        ${TRANSCRIPT_MATCH_CANDIDATES}, ${JSON.stringify(filters)}::jsonb) as v
      where v.distance <= ${1 - transcript.floor}::double precision
    ),
    tvec as materialized (
      select t.work_id, row_number() over (order by min(t.distance), t.work_id) as r
      from tvecc as t
      group by t.work_id
    ),`;
  const fusedLists = sql`lex as materialized (
      select s.work_id, s.score, row_number() over (order by s.score desc, s.work_id) as r
      from (
        select d.work_id, ${rank} as score
        from work_documents as d cross join query
        where ${sql.join(where, sql` and `)}
      ) as s
    ),
    ${imageLists}
    tlexc as materialized (${transcriptCandidates(transcriptWhere)}),
    tlex as materialized (
      select t.work_id, row_number() over (order by max(t.score) desc, t.work_id) as r
      from tlexc as t
      group by t.work_id
    ),
    ${transcriptVectorLists}
    tchunks as materialized (
      select t.chunk_id, t.work_id, t.file_set_id, min(t.kr) as kr, min(t.vr) as vr
      from (
        select l.chunk_id, l.work_id, l.file_set_id,
          row_number() over (order by l.score desc, l.chunk_id) as kr, null::bigint as vr
        from tlexc as l
        ${
          transcript === undefined
            ? sql``
            : sql`union all
        select v.chunk_id, v.work_id, v.file_set_id,
          null, row_number() over (order by v.distance, v.chunk_id)
        from tvecc as v`
        }
      ) as t
      group by t.chunk_id, t.work_id, t.file_set_id
    ),
    mode as (
      select ${vectors ? sql`true` : sql`exists (select 1 from tlex)`} as fused,
        exists (select 1 from tlex) as spoken
    ),
    matches as materialized (
      select ${documentColumns},
        (case
          when lex.work_id is null and tlex.work_id is null
            then ${image !== undefined ? rrf(sql`vis.r`) : sql`0`} + ${transcript !== undefined ? rrf(sql`tvec.r`) : sql`0`}
          when mode.spoken then ${rrf(sql`lex.r`)} + ${rrf(sql`tlex.r`)}
          else lex.score end)::real as rank,
        case when lex.work_id is null and tlex.work_id is null then 1 else 0 end as band,
        case when lex.work_id is null and tlex.work_id is null then 0::bigint
          else coalesce(least(${image !== undefined ? sql`vis.r` : sql`null::bigint`}, ${transcript !== undefined ? sql`tvec.r` : sql`null::bigint`}), ${UNDATED}::bigint) end as tie,
        mode.fused, lex.r as keyword_rank,
        ${image !== undefined ? sql`vis.r as image_rank, vis.image_count` : sql`null::bigint as image_rank, null::bigint as image_count`},
        least(tlex.r${transcript !== undefined ? sql`, tvec.r` : sql``}) as transcript_rank${extra.columns}
      from (
        select work_id from lex
        ${image !== undefined ? sql`union select work_id from vis` : sql``}
        union select work_id from tlex
        ${transcript !== undefined ? sql`union select work_id from tvec` : sql``}
      ) as u
      join work_documents as d on d.work_id = u.work_id
      cross join mode
      left join lex on lex.work_id = u.work_id
      ${image !== undefined ? sql`left join vis on vis.work_id = u.work_id` : sql``}
      left join tlex on tlex.work_id = u.work_id
      ${transcript !== undefined ? sql`left join tvec on tvec.work_id = u.work_id` : sql``}${extra.joins}
    )`;
  const matches = !hasQuery
    ? // Without a query the page reads the documents in sort order through their indexes and
      // stops at the page; only live counts read them all.
      sql`matches as not materialized (
      select ${documentColumns}, ${rank} as rank, 0 as band${extra.columns}
      from work_documents as d cross join query${extra.joins}
      where ${sql.join(where, sql` and `)}
    )`
    : fusedLists;

  /** Canvas number (1-based) of file set `fileSet` in work `m`'s manifest, or null. */
  const pageOf = (fileSet: SQL): SQL => sql`(
    select c.n from (
      select s.id, row_number() over (order by s.rank, s.file_set_id, s.seq) as n
      from (${canvasSources(sql`m.work_id`)}) as s
    ) as c
    where c.id = ${fileSet}
  )`;
  const imageMatches =
    image === undefined
      ? sql`'imageFileSetId', null, 'images', '[]'::json,`
      : // The page's hits only: each matching image with its page in the work's manifest.
        sql`'imageFileSetId', (
          select i.file_set_id from img as i where i.work_id = m.work_id
          order by i.distance, i.file_set_id limit 1
        ),
        'images', (
          select coalesce(json_agg(json_build_object('fileSetId', x.file_set_id,
            'similarity', round((1 - x.distance)::numeric, 3), 'page', x.page)
            order by x.distance, x.file_set_id), '[]'::json)
          from (
            select i.file_set_id, i.distance, ${pageOf(sql`i.file_set_id`)} as page
            from img as i
            where i.work_id = m.work_id
            order by i.distance, i.file_set_id
            limit ${MAX_MATCHED_IMAGES}
          ) as x
        ),`;
  // A window's score among the work's windows: its reciprocal ranks in the two transcript lists.
  const momentScore = sql`${rrf(sql`t.kr`)} + ${rrf(sql`t.vr`)}`;
  const moments = sql`(
    select coalesce(json_agg(json_build_object(
      'fileSetId', x.file_set_id, 'page', x.page,
      'startMs', coalesce(x.word_ms, case when x.kr is not null then x.start_ms
        else greatest(x.start_ms - ${MOMENT_PRE_ROLL_MS}, 0) end),
      'endMs', x.end_ms, 'quote', x.quote,
      'keyword', x.kr is not null, 'meaning', x.vr is not null
    ) order by x.score desc, x.start_ms, x.chunk_id), '[]'::json)
    from (
      select t.chunk_id, t.file_set_id, t.kr, t.vr, ${momentScore} as score,
        c.start_ms, c.end_ms, ${pageOf(sql`t.file_set_id`)} as page,
        ${momentAnchorMs} as word_ms,
        ${headlineJson(unmarked(sql`c.text`), sql`query.thl`)} as quote
      from tchunks as t
      join content_chunks as c on c.id = t.chunk_id
      where t.work_id = m.work_id
      order by ${momentScore} desc, c.start_ms, t.chunk_id
      limit ${MAX_MATCHED_MOMENTS}
    ) as x
  )`;
  const match = !hasQuery
    ? sql`null::json`
    : sql`case when m.fused then json_build_object('keyword', m.keyword_rank, 'image', m.image_rank,
        ${imageMatches}
        'imageCount', coalesce(m.image_count, 0),
        'transcript', m.transcript_rank,
        'moments', ${moments},
        'momentCount', (select count(*) from tchunks as t where t.work_id = m.work_id)
      ) end`;

  // The Type facet ORs its values, so with a type filter its own counts are of the keyword
  // matches without it (every other count is of the matches with it): choosing Audio still
  // offers Video, with the works it would add.
  const typeCounts =
    withFacets && (filters.type?.length ?? 0) > 0
      ? sql`,
    type_counts as materialized (
      select 'type'::text as facet, v.value, v.value as label, count(*)::int as count
      from work_documents as m
      cross join unnest(m.facet_types) as v(value)
      where m.work_id in (${keywordWorkIds(
        hasQuery,
        filterConditions(filters, { type: false }),
        excludedQuery,
      )})
      group by v.value
    )`
      : undefined;

  const statement = sql`
    with ${queryCte(parsed)},
    ${matches},
    page as (
      select m.*, ${key} as key from matches as m where ${keyset} order by ${order} limit ${limit + 1}
    ),
    ${counts}${typeCounts ?? sql``}
    select json_build_object(
      'total', (select coalesce(sum(c.count), 0)::int from counts as c where c.facet = 'total'),
      'similarTotal', (select coalesce(sum(c.count), 0)::int from counts as c where c.facet = 'similar'),
      'hits', (
        select coalesce(json_agg(json_build_object('hit', json_build_object(
          'id', d.work_id,
          'accessionNumber', d.doc ->> 'accessionNumber',
          'title', d.doc ->> 'title',
          'workType', d.doc ->> 'workType',
          'behavior', d.doc ->> 'behavior',
          'yearStart', d.year_start,
          'yearEnd', d.year_end,
          'representativeFileSetId', d.doc ->> 'representativeFileSetId',
          'collections', ${publicCollectionsJson(sql`d.facet_collections`)},
          'creators', ${distinctJson(sql`mods_field_values(d.doc #> '{mods,name}', 'namePart')`)},
          'genres', ${distinctJson(sql`mods_field_values(d.doc #> '{mods,genre}', 'value')`)},
          'snippet', ${snippetJson},
          'score', ${hasQuery ? sql`m.rank` : sql`null::real`},
          'band', ${hasQuery ? sql`case when m.band = 0 then 'keyword' else 'similar' end` : sql`null`},
          'match', ${match}
        ), 'key', m.key) order by ${order}), '[]'::json)
        from page as m join work_documents as d on d.work_id = m.work_id cross join query
      ),
      'facets', ${withFacets ? countsJson(facetLimit, typeCounts !== undefined ? sql`type_counts` : undefined) : NO_FACETS}
    )::text as result
  `;

  const [row] = rowsOf<{ result: string }>(await db.execute(statement));
  if (row === undefined) throw new Error('search returned no row');
  const raw = jsonValue(row.result) as RawResult;
  const more = raw.hits.length > limit;
  const page = raw.hits.slice(0, limit);
  const last = page.at(-1);
  return {
    query: hasQuery ? queryText(parsed) : null,
    sort,
    total: raw.total,
    similarTotal: raw.similarTotal,
    hits: page.map(({ hit }) => ({
      ...hit,
      snippet: hit.snippet === null ? null : snippetOf(hit.snippet),
      match: hit.match === null ? null : matchOf(hit.match),
    })),
    facets: raw.facets,
    next: more && last ? { key: last.key, id: last.hit.id } : null,
    contentSearch: vectors ? 'on' : 'off',
  };
}

/** Lowercase words of a facet key or a prefix, one space before each: ` folk music`. */
const wordsOf = (text: SQL): SQL =>
  sql`(' ' || btrim(regexp_replace(${text}, '[^[:alnum:]]+', ' ', 'g')))`;

/**
 * Every value of one keyed facet over the works a search counts (its keyword matches, as
 * `searchWorks` counts them: records and what is said, never image or meaning matches), with
 * their counts, filtered by word prefixes, sorted and paged: one statement. A selected value
 * of the facet is among them, as every match has it.
 */
export async function facetValues(
  db: Executor,
  request: FacetValuesRequest,
): Promise<FacetValuesResult> {
  if (!isKeyedFacet(request.facet)) throw new Error(`no value list for ${String(request.facet)}`);
  const q = request.q?.trim() ?? '';
  const parsed = parseQuery(q);
  const filters = request.filters ?? {};
  const offset = Math.max(request.offset ?? 0, 0);
  const limit = Math.min(
    Math.max(request.limit ?? DEFAULT_FACET_VALUES_PAGE, 1),
    MAX_FACET_VALUES_PAGE,
  );
  const exclusions = exclusionsOf(parsed);
  const excludedQuery = exclusions !== null ? tsqueryOf(exclusions, { prefix: false }) : undefined;
  const prefix = (request.prefix ?? '').trim();
  const prefixCondition =
    prefix === ''
      ? sql`true`
      : // Each word of the prefix begins a word of the key, in order: "% folk% mu%".
        sql`${wordsOf(sql`v.value`)} like (replace(${wordsOf(sql`facet_key(${prefix})`)}, ' ', '% ') || '%')`;
  const order = request.sort === 'alpha' ? sql`v.value` : sql`v.count desc, v.value`;
  const statement = sql`
    with ${queryCte(parsed)},
    terms as materialized (
      select t.value, t.label, count(*) as n
      from work_documents as m
      cross join lateral (${sql.raw(facetTerms(request.facet))}) as t
      where m.work_id in (${keywordWorkIds(q !== '', filterConditions(filters), excludedQuery)})
      group by t.value, t.label
    ),
    vals as materialized (
      select v.value, v.label, v.count from (
        select g.value, (array_agg(g.label order by g.n desc, g.label))[1] as label,
          sum(g.n)::int as count
        from terms as g
        group by g.value
      ) as v
      where ${prefixCondition}
    )
    select json_build_object(
      'total', (select count(*)::int from vals),
      'values', (
        select coalesce(json_agg(json_build_object('value', p.label, 'label', p.label, 'count', p.count) order by p.n), '[]'::json)
        from (
          select v.label, v.count, row_number() over (order by ${order}) as n
          from vals as v
          order by ${order}
          offset ${offset}
          limit ${limit}
        ) as p
      )
    )::text as result`;
  const [row] = rowsOf<{ result: string }>(await db.execute(statement));
  if (row === undefined) throw new Error('facet values returned no row');
  const raw = jsonValue(row.result) as { total: number; values: FacetValue[] };
  const end = offset + raw.values.length;
  return { values: raw.values, total: raw.total, next: end < raw.total ? end : null };
}

/** A hit's match with its moments' quotes read and their kinds of match listed. */
function matchOf(raw: RawMatch): SearchMatch {
  return {
    ...raw,
    moments: raw.moments.map(({ quote, keyword, meaning, ...moment }) => {
      const { text, highlights } = quote === null ? { text: '', highlights: [] } : snippetOf(quote);
      const via: MomentVia[] = [];
      if (keyword) via.push('keyword');
      if (meaning) via.push('meaning');
      return { ...moment, text, highlights, via };
    }),
  };
}

/** The PostgreSQL implementation of the search port. */
export function postgresSearch(db: Executor): SearchPort {
  return {
    search: (request) => searchWorks(db, request),
    facetValues: (request) => facetValues(db, request),
  };
}
