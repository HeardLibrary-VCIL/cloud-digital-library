-- Hand-written (ADR 0041): Nova MME image rows at 3,072-d, the model's largest size (captain,
-- 2026-10-28). They sit beside the 1,024-d rows (same table, model `nova-mme-3072`) with their
-- own partial HNSW index on the cast; pgvector indexes halfvec up to 4,000 dimensions. Load
-- pgvector first, as in 0012: until its library is loaded, hnsw.iterative_scan is a placeholder
-- Aurora's rds_superuser may not name in a function's SET clause.
SELECT '[0]'::vector;
--> statement-breakpoint
CREATE INDEX "content_embeddings_image_nova_mme_3072_hnsw" ON "content_embeddings"
  USING hnsw (("embedding"::halfvec(3072)) halfvec_cosine_ops)
  WHERE "kind" = 'image' AND "model" = 'nova-mme-3072';
--> statement-breakpoint
-- nearest_public_image_matches (0013) for the 3,072-d rows: one function per model, so that
-- the planner can use that model's partial index.
CREATE FUNCTION nearest_public_image_matches_3072(q halfvec(3072), k bigint, filters jsonb)
RETURNS TABLE (work_id uuid, file_set_id uuid, distance double precision)
LANGUAGE sql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
AS $$
  WITH candidates AS MATERIALIZED (
    SELECT e.work_id, e.file_set_id, e.embedding::halfvec(3072) <=> q AS distance
    FROM content_embeddings AS e
    JOIN work_documents AS d ON d.work_id = e.work_id
    WHERE e.kind = 'image' AND e.model = 'nova-mme-3072' AND e.embedding IS NOT NULL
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
    ORDER BY e.embedding::halfvec(3072) <=> q
    LIMIT k
  )
  SELECT c.work_id, c.file_set_id, c.distance
  FROM candidates AS c
  ORDER BY c.distance, c.file_set_id
$$;
