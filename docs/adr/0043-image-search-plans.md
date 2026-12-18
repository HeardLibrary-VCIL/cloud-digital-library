# 0043. Image search builds its filters as literals so the planner uses the HNSW index

- **Status:** Accepted; its `ef_search` of 200 is raised to 800 by [ADR 0045](0045-image-search-ef-search-800.md)
- **Date:** 2026-11-04
- **Deciders:** project lead (load test option A, "real CC0 images through the pipeline, 10k first,
  then 100k, 200k, 500k", which carries this fix as its prerequisite); core team (the function shape,
  the plan test)
- **Slice:** load-test prerequisite (report section 7, items 1 and 2)

## Context

Search compares the query vector with image rows through `nearest_public_image_matches`
(migration 0013, 1,024-d) and `nearest_public_image_matches_3072` (0014), SQL functions that
take the search's filters as JSON (ADR 0041). They filtered `work_documents` with
`d.facet_subjects @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'subject'))` and so on
for every facet, present or not.

The load test against a copy of demo's schema found that the planner cannot estimate those
subqueries: it takes the filter to keep one work, plans a nested loop over that work's images
and sorts them by distance, and so scans every public image exactly instead of reading the
HNSW index. Image matching p50, unfiltered:

| Images | SQL function (0014) | Literal filters (0015) |
| -----: | ------------------: | ---------------------: |
|    10k |               28 ms |                 6-9 ms |
|   200k |              556 ms |                 6-9 ms |
|   500k |               2.4 s |                 6-9 ms |

At 500k images, recall@10 with pgvector's default `hnsw.ef_search` (40) was 0.88-0.92;
at 200 it was 0.98, for 2-3 ms more.

## Decision

- **Migration 0015** replaces both functions, same signatures and results, with PL/pgSQL that
  builds the statement with only the filters the search has, as literals, and runs it with
  `EXECUTE ... USING q, k`. The planner then sees real values (`facet_genres @>
'{photographs}'::text[]`, `coalesce(year_start, '1899'::int) <= '1899'::int`) and costs the
  HNSW index against them.
- **One builder, `image_search_filter_conditions(filters jsonb)`**, shared by both functions:
  - facet values reach the statement only through `format('%L')`, the years only as `%L::int`
    (a non-integer year fails the cast before any statement runs);
  - column names come from the function's fixed list (`subject`, `name`, `genre`, `language`,
    `collection`) through `%I`; other JSON keys are ignored;
  - an empty or missing array adds no predicate, as `@> '{}'` matched everything before;
  - a `year` key keeps 0012's rule: an undated work never matches a year filter.
  - The query vector and `k` stay bind parameters.
- **`SET hnsw.ef_search = 200`** beside `SET hnsw.iterative_scan = 'relaxed_order'` on both
  functions. Settings ride on the function because the Data API resets sessions (ADR 0040).
- **0012's `nearest_public_image_works` is dropped.** Nothing has called it since search moved to
  per-image matches (0013); only its own tests did, now pointed at
  `nearest_public_image_matches`.
- **The plan is tested.** `packages/db/test/search-images-plan.test.ts` loads PGlite's
  `auto_explain`, which logs the plan of the statement the function runs, with 200 random
  3,072-d images and table statistics scaled to 500k images. An unfiltered call with search's
  `k` of 200 must use `content_embeddings_image_nova_mme_3072_hnsw`; the SQL version of 0014 is
  planned there as a nested loop without the index. A filtered call must show its filters as
  literals and no subquery.

## Consequences

- Each call plans its statement afresh (dynamic SQL is not cached). Planning is a fraction of a
  millisecond against the 6-9 ms measured.
- A selective filter may still be planned without the index (a nested loop over the few
  matching works), which is the right plan for it; iterative scans cover the case where the
  index is used and most candidates fail the filter.
- `search.ts` is unchanged: it still passes the filters as JSON.

## Alternatives considered

- **Keep SQL functions and pass arrays as typed parameters.** A generic plan still cannot see
  the values, and the absent filters would still be predicates (`@> '{}'`).
- **Raise `ef_search` only.** It fixes recall, not the exact scan.
- **Inline the image query in `searchWorks`.** It would duplicate the filter rules there, and
  every caller of the functions would have to repeat the session settings.
