# 0048. Image search is pinned to the HNSW index

- **Status:** Accepted; supersedes [ADR 0045](0045-image-search-ef-search-800.md)'s re-check of
  the plan at each corpus size
- **Date:** 2026-11-06
- **Deciders:** project lead ("lets kick off this task", on the internal slow-search report's "Pin the image
  search to its index"); core team (the setting, the plan tests)
- **Slice:** load-test follow-up (internal load-test report §P5; internal collection search latency report)

## Context

ADR 0045 kept `hnsw.ef_search = 800` on `nearest_public_image_matches` and
`nearest_public_image_matches_3072` because the planner used the HNSW index with it at 200k
images, and asked for an `EXPLAIN` on the stage at every change of size. The 500k ingest on demo
(2026-11-05) showed why that is not enough: the planner's choice between the index and an exact
scan of every vector is **not monotonic in the corpus size**.

| Images on demo | `ef_search` | Plan                                     | Image search on the database |
| -------------: | ----------: | ---------------------------------------- | ---------------------------: |
|           200k |         400 | Parallel Seq Scan + Sort (exact)         |                       560 ms |
|           200k |         800 | HNSW index                               |                        22 ms |
|      ~320-345k |         800 | **Parallel Seq Scan + Sort (exact)**     |    **~1.0-1.1 s, every one** |
|           500k |         800 | HNSW index (est. 29,058 vs exact 41,509) |                     15-43 ms |

Statistics were current throughout (122 autoanalyzes during the ingest): it is pgvector's cost
model at each size. With `SET LOCAL enable_seqscan = off` the same 20 statements at ~330k took a
median of 63 ms against 1,076 ms as deployed.

A search with a rare filter (one collector's 282 or 3,078 works) is planned as an exact
comparison over the matching works only: a bitmap scan of a facet's GIN index on
`work_documents`, then their images through `content_embeddings_work_id_idx`, then a sort. That
plan is right for it and reads no table sequentially.

## Decision

- **Migration 0019** sets `enable_seqscan = off` on both functions (`ALTER FUNCTION ... SET`),
  beside their `hnsw.iterative_scan = relaxed_order` and `hnsw.ef_search = 800`, which are
  unchanged, as are the bodies. Only the functions' statements run with it; the setting is a
  plain planner setting any role may name, so no library needs loading first.
- PostgreSQL does not forbid a disabled plan, it makes it the last resort; every plan these
  statements need has an index path, so none is left to fall back on.
- **The plan tests** (`packages/db/test/search-images-plan.test.ts`), at statistics scaled to
  200k and 500k images:
  - unfiltered and broadly filtered calls use `content_embeddings_image_nova_mme_3072_hnsw`;
  - a rare filter reads `work_documents_facet_genres_idx` (bitmap) and
    `content_embeddings_work_id_idx`, without HNSW and without a sequential scan;
  - with session costs that make an exact scan the cheapest plan, the function's statement run
    outside it reads every image (`Seq Scan on content_embeddings`), and the function still uses
    the index, unfiltered and broadly filtered. This is the trap demo hit, which the fixture's
    small tables cannot reach by size alone.

## Consequences

- **No plan check per corpus size.** ADR 0045's `EXPLAIN` before each change of size is no
  longer required. A change of `ef_search` or of the functions still deserves one on the stage
  (0045's SQL, with `SET LOCAL enable_seqscan = off` added), mostly for latency and recall.
- A filter between rare and broad can still choose either the HNSW index with iterative scans or
  the exact plan over its works via GIN. Both are bounded; neither is the scan of every vector.
- **Not fixed here** (internal load-test report §P5.6): the graph trap (_a girl and her little dog_
  returning 200 specimens below the floor, needs an index rebuild or per-domain indexes), and
  filtered searches running dry at `hnsw.max_scan_tuples` (needs an exact fallback below `k`).
- Cold cache costs are unchanged: a search that reads the index cold still waits on storage.

## On demo after the change

Deployed 2026-11-06 (`demo-20261106-2`, Data stack only) at 500,568 image vectors (3,072-d),
PostgreSQL 17.9, both functions reading `enable_seqscan=off` in `pg_proc.proconfig`.
`EXPLAIN (ANALYZE, BUFFERS)` of the function's statement with its settings, three stored image
vectors as queries; then the function itself twice (warm):

| Filter                                 | Plan                                                                  | Function, warm | Rows (of 200) |
| -------------------------------------- | --------------------------------------------------------------------- | -------------: | ------------- |
| none                                   | HNSW index                                                            |       14-21 ms | 200           |
| collection, 218k works (broad)         | HNSW index, iterative scan                                            |     100-116 ms | 0, 0 and 44   |
| name Auguste Edouart, 252 works (rare) | GIN bitmap on `work_documents`, then `content_embeddings_work_id_idx` |         4.3 ms | 200           |

No plan had a sequential scan. The first run of each new query vector took 0.6-4.4 s, all of it
in the HNSW index node reading pages from storage (cold cache; the collection search latency
report), not in an exact scan. The broad filter's 0 and 44 rows are the dry-filter problem this
ADR does not address.

Five searches through the Public API (`search;dur`, each sent twice): 769-1,773 ms the first
time (with embedding 221-344 ms on top), 59-96 ms on repeat.

## Alternatives considered

- **Keep re-checking at each size** (ADR 0045). The trap appeared between two checkpoints, during
  an ingest, and lasted until the corpus grew past it: nobody was there to re-check.
- **`ef_search` 1000.** Used the index at ~330k, but is pgvector's maximum and only moves the
  cut-over; the next size may flip it again.
- **`SET enable_seqscan = off` per session in `search.ts`.** The Data API resets sessions
  (ADR 0040), and other callers of the functions would have to repeat it.
