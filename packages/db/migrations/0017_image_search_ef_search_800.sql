-- Hand-written (ADR 0045): load pgvector into this session first, as in 0012 and 0015: until its
-- library is loaded, the hnsw.* settings are placeholders Aurora's rds_superuser may not name in
-- a function's SET clause.
SELECT '[0]'::vector;
--> statement-breakpoint
-- ef_search 200 (0015) gave recall@10 0.969 at 200k images on demo; 800 gives 1.000 for about
-- 12 ms more and still uses the HNSW index there. 400 does not: pgvector's cost estimate grows
-- with ef_search and at 200k rows it made the planner prefer an exact scan (560 ms). The
-- cut-over depends on the corpus size, so every change of size or setting needs an EXPLAIN on
-- the stage (ADR 0045). The functions' bodies and their other setting are unchanged.
ALTER FUNCTION nearest_public_image_matches(halfvec(1024), bigint, jsonb) SET hnsw.ef_search = 800;
--> statement-breakpoint
ALTER FUNCTION nearest_public_image_matches_3072(halfvec(3072), bigint, jsonb) SET hnsw.ef_search = 800;
