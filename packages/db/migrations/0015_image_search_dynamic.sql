-- Hand-written (ADR 0043): load pgvector into this session first, as in 0012: until its library
-- is loaded, the hnsw.* settings are placeholders Aurora's rds_superuser may not name in a
-- function's SET clause.
SELECT '[0]'::vector;
--> statement-breakpoint
-- The search's filters (the `filters` JSON of nearest_public_image_matches, 0013) as SQL
-- predicates on work_documents `d`, one per filter present: ' AND d.facet_subjects @> ...'.
-- The values reach the SQL only as literals (%L), the years cast to int, and the column names
-- come from the fixed list here, so no filter value can change the statement. An empty string
-- when there are no filters.
CREATE FUNCTION image_search_filter_conditions(filters jsonb)
RETURNS text
LANGUAGE plpgsql IMMUTABLE
AS $fn$
DECLARE
  cond text := '';
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['subject', 'name', 'genre', 'language', 'collection'] LOOP
    IF jsonb_typeof(filters -> f) = 'array' AND jsonb_array_length(filters -> f) > 0 THEN
      cond := cond || format(' AND d.%I @> %L::text[]', 'facet_' || f || 's',
        ARRAY(SELECT jsonb_array_elements_text(filters -> f)));
    END IF;
  END LOOP;
  IF filters ? 'year' THEN
    cond := cond || format(' AND (d.year_start IS NOT NULL OR d.year_end IS NOT NULL)'
      ' AND coalesce(d.year_start, %1$L::int) <= %1$L::int'
      ' AND coalesce(d.year_end, %2$L::int) >= %2$L::int',
      (filters #>> '{year,to}')::int, (filters #>> '{year,from}')::int);
  END IF;
  RETURN cond;
END
$fn$;
--> statement-breakpoint
-- nearest_public_image_matches (0013) and its 3,072-d twin (0014), same signatures and results,
-- rewritten in PL/pgSQL so that only the filters a search has become predicates, as literals.
-- The SQL versions filtered with `@> ARRAY(SELECT ...)` subqueries, which the planner estimates
-- at one row, so it scanned every public image exactly instead of using the HNSW index: 556 ms
-- at 200k images, 2.4 s at 500k; this version takes 6-9 ms at every size (load-test report,
-- 2026-11). ef_search 200 (default 40) lifts recall@10 at 500k from about 0.9 to 0.98 for
-- 2-3 ms. The query vector and k stay parameters ($1, $2).
CREATE OR REPLACE FUNCTION nearest_public_image_matches(q halfvec(1024), k bigint, filters jsonb)
RETURNS TABLE (work_id uuid, file_set_id uuid, distance double precision)
LANGUAGE plpgsql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 200
AS $fn$
BEGIN
  RETURN QUERY EXECUTE format($q$
    WITH candidates AS MATERIALIZED (
      SELECT e.work_id, e.file_set_id,
        (e.embedding::halfvec(1024) <=> $1)::double precision AS distance
      FROM content_embeddings AS e
      JOIN work_documents AS d ON d.work_id = e.work_id
      WHERE e.kind = 'image' AND e.model = 'nova-mme-1024' AND e.embedding IS NOT NULL
        AND d.is_public%s
      ORDER BY e.embedding::halfvec(1024) <=> $1
      LIMIT $2
    )
    SELECT c.work_id, c.file_set_id, c.distance
    FROM candidates AS c
    ORDER BY c.distance, c.file_set_id
  $q$, image_search_filter_conditions(filters)) USING q, k;
END
$fn$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION nearest_public_image_matches_3072(q halfvec(3072), k bigint, filters jsonb)
RETURNS TABLE (work_id uuid, file_set_id uuid, distance double precision)
LANGUAGE plpgsql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 200
AS $fn$
BEGIN
  RETURN QUERY EXECUTE format($q$
    WITH candidates AS MATERIALIZED (
      SELECT e.work_id, e.file_set_id,
        (e.embedding::halfvec(3072) <=> $1)::double precision AS distance
      FROM content_embeddings AS e
      JOIN work_documents AS d ON d.work_id = e.work_id
      WHERE e.kind = 'image' AND e.model = 'nova-mme-3072' AND e.embedding IS NOT NULL
        AND d.is_public%s
      ORDER BY e.embedding::halfvec(3072) <=> $1
      LIMIT $2
    )
    SELECT c.work_id, c.file_set_id, c.distance
    FROM candidates AS c
    ORDER BY c.distance, c.file_set_id
  $q$, image_search_filter_conditions(filters)) USING q, k;
END
$fn$;
--> statement-breakpoint
-- 0012's per-work function: no code calls it since search moved to the per-image matches (0013).
DROP FUNCTION nearest_public_image_works(halfvec(1024), bigint, jsonb);
