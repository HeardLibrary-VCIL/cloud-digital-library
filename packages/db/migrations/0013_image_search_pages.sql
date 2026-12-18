-- Hand-written (S14b, ADR 0041): load pgvector into this session first, as in 0012: until its
-- library is loaded, hnsw.iterative_scan is a placeholder Aurora's rds_superuser may not name in
-- a function's SET clause.
SELECT '[0]'::vector;
--> statement-breakpoint
-- Hand-written (S14b, ADR 0041): every public image nearest to a query vector among the first
-- `k` that pass the search's filters, nearest first, so a search shows all of a work's matching
-- pages (captain, 2026-10-28: "if two pages of a work match, show both"). The same filters and
-- iterative scans as nearest_public_image_works (0012), which stays until the deployed code no
-- longer calls it (expand, then contract).
CREATE FUNCTION nearest_public_image_matches(q halfvec(1024), k bigint, filters jsonb)
RETURNS TABLE (work_id uuid, file_set_id uuid, distance double precision)
LANGUAGE sql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
AS $$
  WITH candidates AS MATERIALIZED (
    SELECT e.work_id, e.file_set_id, e.embedding::halfvec(1024) <=> q AS distance
    FROM content_embeddings AS e
    JOIN work_documents AS d ON d.work_id = e.work_id
    WHERE e.kind = 'image' AND e.model = 'nova-mme-1024' AND e.embedding IS NOT NULL
      AND d.is_public
      AND d.facet_subjects @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'subject'))
      AND d.facet_names @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'name'))
      AND d.facet_genres @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'genre'))
      AND d.facet_languages @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'language'))
      AND d.facet_collections @> ARRAY(SELECT jsonb_array_elements_text(filters -> 'collection'))
      AND (NOT filters ? 'year' OR (
        (d.year_start IS NOT NULL OR d.year_end IS NOT NULL)
        AND coalesce(d.year_start, (filters #>> '{year,to}')::int) <= (filters #>> '{year,to}')::int
        AND coalesce(d.year_end, (filters #>> '{year,from}')::int) >= (filters #>> '{year,from}')::int
      ))
    ORDER BY e.embedding::halfvec(1024) <=> q
    LIMIT k
  )
  SELECT c.work_id, c.file_set_id, c.distance
  FROM candidates AS c
  ORDER BY c.distance, c.file_set_id
$$;
