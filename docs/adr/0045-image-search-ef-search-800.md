# 0045. Image search reads the HNSW index with ef_search 800

- **Status:** Accepted; its plan re-check at each size is superseded by [ADR 0048](0048-image-search-pinned-to-index.md), which pins the functions to the index
- **Date:** 2026-11-05
- **Deciders:** project lead ("yeah fix the two small fixes and then start on A", at the 200k
  load-test checkpoint); core team (the value, the plan test)
- **Slice:** load-test follow-up (internal load-test report §P4.6, §P4.7)

## Context

ADR 0043 set `hnsw.ef_search = 200` on `nearest_public_image_matches` and
`nearest_public_image_matches_3072`. On demo at 200k images, with the real query vectors of the
load test (26 queries, exact top-200 as the reference):

| `ef_search`        | recall@10 (lowest) | recall@200 | Image query on the database, p50 (max) | Plan           |
| ------------------ | -----------------: | ---------: | -------------------------------------: | -------------- |
| 200 (0015)         |       0.969 (0.80) |      0.931 |                          9.4 ms (15.3) | HNSW index     |
| 400                |       1.000 (1.00) |      1.000 |                           560 ms (568) | **exact scan** |
| 500                |                  – |          – |                                      – | HNSW index     |
| **800 (this ADR)** |   **1.000 (1.00)** |      0.983 |                     **21.9 ms (37.4)** | HNSW index     |

pgvector's cost estimate for an HNSW scan grows with `ef_search`, and the estimate for a
parallel exact scan grows with the table. At 200k rows and 400 the exact scan looked cheaper, so
Postgres read every vector; at 500 and 800 the estimate fell below it again, and at 100k rows
400 still used the index. **Which plan a value gets depends on the corpus size.**

A check on demo before this change (2026-11-05, the function's statement under `EXPLAIN
ANALYZE`, warm, a stored image vector as the query) found the same trap for filtered searches:
with `genre = Prints` (23,468 of 200k public works) at 200 the planner chose the exact scan
(570 ms); at 800 it used the index (26 ms), as it did unfiltered (25 ms; 200: 11 ms).

## Decision

- **Migration 0017** sets `hnsw.ef_search = 800` on both functions (`ALTER FUNCTION ... SET`),
  after loading pgvector in the session as 0012 and 0015 do (Aurora's `rds_superuser` may not
  name `hnsw.*` before the library is loaded). Bodies and `hnsw.iterative_scan` are unchanged.
- **The plan test** (`packages/db/test/search-images-plan.test.ts`) runs at statistics scaled to
  200k and to 500k images, with Aurora's two parallel workers per gather allowed. An unfiltered
  call and a call with a filter most works pass must both use
  `content_embeddings_image_nova_mme_3072_hnsw`; filters must still appear as literals.

## Consequences

- Image matching costs ~12 ms more on the database at 200k (9 → 22 ms p50) for recall@10 1.000;
  the Oz book comes back on "a house flying in a tornado".
- **The test cannot prove the plan on a stage.** PostgreSQL takes a table's pages from its files
  and only the density from the statistics, so a fixture of 200 rows cannot reproduce demo's
  400 trap. **Every change of corpus size (next: 500k) or of `ef_search` needs an `EXPLAIN` of
  the function's statement on the stage**, with the function's settings in the transaction:

  ```sql
  BEGIN;
  SET LOCAL hnsw.iterative_scan = 'relaxed_order';
  SET LOCAL hnsw.ef_search = 800;
  EXPLAIN SELECT e.work_id FROM content_embeddings AS e
    JOIN work_documents AS d ON d.work_id = e.work_id
    WHERE e.kind = 'image' AND e.model = 'nova-mme-3072' AND e.embedding IS NOT NULL AND d.is_public
    ORDER BY e.embedding::halfvec(3072) <=> '<a query vector>'::halfvec(3072) LIMIT 200;
  ROLLBACK;
  ```

  The plan must read `Index Scan using content_embeddings_image_nova_mme_3072_hnsw`. A
  `Parallel Seq Scan` with a `Sort` means the value has hit the trap at this size; pick the
  nearest value that uses the index (measure recall there) and ship it in a migration.

## Alternatives considered

- **400.** Exact scans at 200k: every image search ~0.5 s.
- **Pin the index** (`SET enable_seqscan = off` on the functions). It removes the trap at every
  size, but also forbids the exact plan where it is right (a selective filter over few works,
  ADR 0043) and needs its own plan checks. A product decision, not taken here. (Taken in
  ADR 0048 after the trap appeared at ~330k images; the selective filter's exact plan reads GIN
  and btree indexes, so the pin keeps it.)
