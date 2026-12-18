import { sql } from 'drizzle-orm';
import { rowsOf, type Database } from './client.js';
import { facetCountRows, MAX_FACET_LIMIT } from './search.js';

/**
 * Browse facets (ADR 0046): the total and facet counts of a search without a query, counted
 * ahead of time for every public work (scope `''`) and for each collection public documents
 * list (scope: its id). `searchWorks` reads them instead of counting every public work on each
 * browse (1.2 s at 200k works on demo, growing with the library); the page of hits is still
 * read live. The refresher function runs this after the writes the outbox announces, so the
 * counts trail writes by its batching window and the refresh itself.
 */

/** One refresh at a time; a refresh that waited counts what committed by the time it ran. */
const REFRESH_LOCK = sql`pg_advisory_xact_lock(hashtext('cdl.browse_facets'))`;

export interface BrowseFacetsRefresh {
  /** False when a refresh that started after `changedBefore` had already counted. */
  readonly refreshed: boolean;
  /** Scopes written: every public work's, and one per listed collection. */
  readonly scopes: number;
}

export interface BrowseFacetsRefreshOptions {
  /**
   * The changes to count committed before this time: when the last refresh started later, it
   * counted them, and this one is skipped. Without it, always refresh.
   */
  readonly changedBefore?: Date | undefined;
}

/**
 * Counts every browse scope again from the public documents and replaces the stored counts, in
 * one transaction (readers keep the previous counts until it commits). Term facets keep their
 * top `MAX_FACET_LIMIT` values (the most a search asks for); collections and decades keep all,
 * since collections are named, and unlisted ones dropped, when a search reads them.
 */
export async function refreshBrowseFacets(
  db: Database,
  options: BrowseFacetsRefreshOptions = {},
): Promise<BrowseFacetsRefresh> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select ${REFRESH_LOCK}`);
    if (options.changedBefore !== undefined) {
      const [covered] = rowsOf<{ covered: boolean }>(
        await tx.execute(sql`select exists (
          select 1 from browse_facets
          where refreshed_at > ${options.changedBefore.toISOString()}::timestamptz
        ) as covered`),
      );
      if (covered?.covered === true) return { refreshed: false, scopes: 0 };
    }
    await tx.execute(sql`delete from browse_facet_counts`);
    await tx.execute(sql`delete from browse_facets`);
    // One statement, so the counts and their time are of one snapshot of the documents.
    const [written] = rowsOf<{ scopes: number }>(
      await tx.execute(sql`
        with counts as (
          ${facetCountRows({
            from: sql`work_documents as m cross join lateral (
              select ''::text as scope union all select unnest(m.facet_collections)
            ) as s`,
            where: sql`m.is_public`,
            scope: sql`s.scope`,
          })}
        ),
        kept as materialized (
          select r.scope, r.facet, r.value, r.label, r.count
          from (
            select c.*, row_number() over (
              partition by c.scope, c.facet order by c.count desc, c.value
            ) as n
            from counts as c
          ) as r
          where r.facet in ('total', 'collection', 'year') or r.n <= ${MAX_FACET_LIMIT}
        ),
        stored as (
          insert into browse_facet_counts (scope, facet, value, label, count)
          select scope, facet, value, label, count from kept
        ),
        scopes as (
          insert into browse_facets (scope, refreshed_at)
          select scope, statement_timestamp() from kept where facet = 'total'
          returning scope
        )
        select count(*)::int as scopes from scopes`),
    );
    return { refreshed: true, scopes: written?.scopes ?? 0 };
  });
}
