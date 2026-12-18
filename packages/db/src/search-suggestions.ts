import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import type { SuggestionKind } from './schema.js';
import { facetTerms, type KeyedFacet } from './search.js';
import { foldQuotes } from './search-query.js';

/**
 * Suggestions while typing (S4 of the search layer, ADR 0053; the keyword-search report's K2):
 * search itself matches whole words, and what a visitor has typed so far is answered with
 * headings of public works instead (collections, subjects, places, names, genres, titles), each with the
 * number of public works that have it. Choosing one applies it as a facet filter or opens the
 * work, so a fragment never fills the results with words that merely start like it (`Orange
 * Cat` used to list catalogues and cathedrals; `Folk`, folklore and Folkes).
 *
 * `search_suggestions` is refreshed from the public documents (`refreshSearchSuggestions`, after
 * the changes the outbox announces, with the browse facets); `suggestHeadings` reads it and
 * checks every heading against the current documents and collections, so a heading whose works
 * were made private since the last refresh is never shown.
 */

/** Suggestions per answer. */
export const MAX_SUGGESTIONS = 8;
/** Headings longer than this are not suggested (a facet filter takes at most 500 characters). */
export const MAX_SUGGESTION_LABEL = 500;
/** A title's works kept for the check at read time (the rest of a common title is not needed). */
export const MAX_TITLE_WORKS = 20;
/** Of the typed text, at most this many characters and words are read. */
export const MAX_SUGGEST_CHARS = 100;
export const MAX_SUGGEST_WORDS = 8;
/** Fewer letters or digits than this suggest nothing (one letter would match most headings). */
export const MIN_SUGGEST_ALPHANUMERICS = 2;
/** Headings ranked before the check at read time; the first `MAX_SUGGESTIONS` that pass it are shown. */
const CANDIDATES = 24;

export interface Suggestion {
  readonly kind: SuggestionKind;
  /** The heading as shown: a collection's current title, a subject, place, name, genre or title. */
  readonly label: string;
  /** The facet filter (a collection id, the subject, place, name or genre) or, for a title, the title. */
  readonly value: string;
  /** Public works with this heading at the last refresh. */
  readonly works: number;
  /** A title held by one work: that work, which the suggestion opens. Otherwise null. */
  readonly workId: string | null;
}

const HAS_TERM = /[\p{L}\p{N}]/u;
const OPERATOR = /^(AND|OR|NOT)$/;

/**
 * The words of what was typed, each read as a prefix: quotes, parentheses and operators of the
 * search syntax are not part of any heading, so they are left out.
 */
export function suggestionWords(q: string): string[] {
  const text = foldQuotes(q).slice(0, MAX_SUGGEST_CHARS);
  if ((text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < MIN_SUGGEST_ALPHANUMERICS) return [];
  return text
    .split(/[\s"()]+/)
    .map((word) => word.replace(/^-+/, ''))
    .filter((word) => HAS_TERM.test(word) && !OPERATOR.test(word))
    .slice(0, MAX_SUGGEST_WORDS);
}

/** Collections first, then subjects and names, genres, and titles (the report's §5.4 order). */
const KIND_ORDER = sql`case s.kind when 'collection' then 4 when 'subject' then 3
  when 'place' then 3 when 'name' then 3 when 'genre' then 2 else 1 end`;

const folded = (text: SQL): SQL => sql`lower(unaccent(cdl_normalize(${text})))`;

/**
 * Up to `MAX_SUGGESTIONS` headings of public works whose words start with the typed words, in
 * any order: headings that begin with the typed text first, then by kind, then by works. Each is
 * checked against the current documents before it is returned: a facet value must still be on a
 * public document, by its key (ADR 0054), and a collection must also still be published and
 * public (its current title is shown), both through `public_document_has_heading` (migration
 * 0024), which reads the facet's GIN index; a title must still be that of one of its public
 * works. Empty for fewer than `MIN_SUGGEST_ALPHANUMERICS` letters or digits.
 */
export async function suggestHeadings(db: Executor, q: string): Promise<Suggestion[]> {
  const words = suggestionWords(q);
  if (words.length === 0) return [];
  const typed = words.join(' ');
  const tsquery = sql.join(
    words.map((word) => sql`cdl_prefix_tsquery('cdl_simple', ${word})`),
    sql` && `,
  );
  const order = sql`starts_with(${folded(sql`s.label`)}, ${folded(sql`${typed}`)}) desc,
    ${KIND_ORDER} desc, s.works desc, s.label, s.kind, s.value`;
  const result = await db.execute(sql`
    with s as materialized (
      select s.kind, s.value, s.label, s.works, s.work_ids
      from search_suggestions as s
      where s.words @@ (${tsquery})
      order by ${order}
      limit ${CANDIDATES}
    )
    select s.kind, s.value, coalesce(col.title, s.label) as label, s.works,
      case when s.kind = 'title' and s.works = 1 then s.work_ids[1]::text end as "workId"
    from s
    left join collections as col
      on s.kind = 'collection' and col.id::text = s.value
      and col.published and col.visibility = 'public'
    where case s.kind
      when 'title' then exists (
        select 1 from work_documents as d
        where d.work_id = any (s.work_ids) and d.is_public and d.doc ->> 'title' = s.label
      )
      when 'collection' then col.id is not null and public_document_has_heading(s.kind, s.value)
      else public_document_has_heading(s.kind, s.value)
    end
    order by ${order}
    limit ${MAX_SUGGESTIONS}
  `);
  return rowsOf<Suggestion>(result).map((row) => ({
    kind: row.kind,
    label: row.label,
    value: row.value,
    works: row.works,
    workId: row.workId ?? null,
  }));
}

/** One refresh at a time; a refresh that waited reads what committed by the time it ran. */
const REFRESH_LOCK = sql`pg_advisory_xact_lock(hashtext('cdl.search_suggestions'))`;

export interface SearchSuggestionsRefresh {
  /** False when a refresh that started after `changedBefore` had already read the changes. */
  readonly refreshed: boolean;
  /** Headings the public documents have now (the table's rows after the refresh). */
  readonly headings: number;
  /** Of them, rows added or changed (label, works or a title's works). */
  readonly written: number;
  /** Rows removed: headings no public document has any more. */
  readonly removed: number;
}

export interface SearchSuggestionsRefreshOptions {
  /**
   * The changes to read committed before this time: when a refresh that started later wrote a
   * row, it read them, and this one is skipped (a refresh that found nothing to change writes
   * none, so the next one runs too, and finds nothing either). Without it, always refresh.
   */
  readonly changedBefore?: Date | undefined;
}

/**
 * Reads every heading of the public documents again and brings the suggestions to them, in one
 * statement (readers keep the previous ones until it commits): each subject, place, name and
 * genre a public document lists (once in any spelling), each published, public collection one
 * lists, and each public title, with its number of public works. Only the difference is written:
 * headings no public document has are deleted, new ones inserted, and a row updated only when
 * its label, works or title works changed. Deleting and writing every row again took over the
 * Data API's 45 s on demo once the table held 238,570 headings (ADR 0055); the difference took
 * 11 s with nothing changed and 17 s with every row changed.
 */
export async function refreshSearchSuggestions(
  db: Database,
  options: SearchSuggestionsRefreshOptions = {},
): Promise<SearchSuggestionsRefresh> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select ${REFRESH_LOCK}`);
    if (options.changedBefore !== undefined) {
      const [covered] = rowsOf<{ covered: boolean }>(
        await tx.execute(sql`select exists (
          select 1 from search_suggestions
          where refreshed_at > ${options.changedBefore.toISOString()}::timestamptz
        ) as covered`),
      );
      if (covered?.covered === true)
        return { refreshed: false, headings: 0, written: 0, removed: 0 };
    }
    // A facet value once per key (ADR 0054), in the spelling most of its works use (ties A to
    // Z), which is also the filter it passes back (any spelling selects it).
    const terms = (kind: KeyedFacet) => sql`
      select ${kind}::text as kind, g.label as value, g.label, g.works, null::uuid[] as work_ids
      from (
        select (array_agg(t.label order by t.n desc, t.label))[1] as label, sum(t.n)::int as works
        from (
          select v.value, v.label, count(*) as n
          from docs as m cross join lateral (${sql.raw(facetTerms(kind))}) as v
          group by v.value, v.label
        ) as t
        group by t.value
      ) as g`;
    // One statement, so every heading and its count are of one snapshot of the documents. The
    // title slice is written `[1 : n]`: the Data API reads `:20` in `[1:20]` as a named parameter
    // ("Cannot find parameter: 20").
    const [result] = rowsOf<{ headings: number; written: number; removed: number }>(
      await tx.execute(sql`
        with docs as materialized (
          select d.work_id, d.doc ->> 'title' as title, d.facet_subjects, d.facet_subject_labels,
            d.facet_places, d.facet_place_labels, d.facet_names, d.facet_name_labels,
            d.facet_genres, d.facet_genre_labels, d.facet_collections
          from work_documents as d
          where d.is_public
        ),
        headings as (
          ${terms('subject')}
          union all
          ${terms('place')}
          union all
          ${terms('name')}
          union all
          ${terms('genre')}
          union all
          select 'collection', col.id::text, col.title, c.works, null::uuid[]
          from (
            select v.value, count(*)::int as works
            from docs as d cross join lateral unnest(d.facet_collections) as v (value)
            group by v.value
          ) as c
          join collections as col on col.id::text = c.value
          where col.published and col.visibility = 'public'
          union all
          select 'title', d.title, d.title, count(*)::int,
            (array_agg(d.work_id order by d.work_id))[1 : ${sql.raw(String(MAX_TITLE_WORKS))}]
          from docs as d
          where coalesce(d.title, '') <> ''
          group by d.title
        ),
        fresh as (
          select h.kind, h.value, h.label, h.works, h.work_ids
          from headings as h
          where h.value <> '' and length(h.label) <= ${sql.raw(String(MAX_SUGGESTION_LABEL))}
        ),
        gone as (
          delete from search_suggestions as s
          where not exists (select 1 from fresh as f where f.kind = s.kind and f.value = s.value)
          returning 1
        ),
        written as (
          insert into search_suggestions as s (kind, value, label, works, work_ids, refreshed_at)
          select f.kind, f.value, f.label, f.works, f.work_ids, statement_timestamp()
          from fresh as f
          on conflict (kind, value) do update
          set label = excluded.label, works = excluded.works, work_ids = excluded.work_ids,
            refreshed_at = excluded.refreshed_at
          where (s.label, s.works, s.work_ids)
            is distinct from (excluded.label, excluded.works, excluded.work_ids)
          returning 1
        )
        select (select count(*) from fresh)::int as headings,
          (select count(*) from written)::int as written,
          (select count(*) from gone)::int as removed`),
    );
    return {
      refreshed: true,
      headings: result?.headings ?? 0,
      written: result?.written ?? 0,
      removed: result?.removed ?? 0,
    };
  });
}
