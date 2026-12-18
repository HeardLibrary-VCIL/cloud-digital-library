-- Hand-written: load pgvector into this session first. Its library registers the hnsw.*
-- settings; until it is loaded, hnsw.iterative_scan is an unregistered placeholder, which only a
-- true superuser may name in a function's SET clause, and Aurora's admin role is rds_superuser
-- ("permission denied to set parameter", demo 2026-10-27). 0011 created its index first, which
-- loaded the library in the same session. All pending migrations run in one transaction.
SELECT '[0]'::vector;
--> statement-breakpoint
-- Hand-written (S14b, ADR 0041): the public works whose images are nearest to a query vector,
-- for search with image results. Like nearest_public_images (0011), but it applies the search's
-- facet and year filters before the limit, so a drill-down still finds its own image matches,
-- and it keeps each work's nearest image only. `filters` holds the search's filters as JSON:
-- `{"subject": [...], "name": [...], "genre": [...], "language": [...], "collection": [...],
-- "year": {"from": 1890, "to": 1899}}`, every key optional, the same rules as searchWorks.
-- HNSW returns at most hnsw.ef_search candidates before filtering, so iterative scans keep going
-- until `k` images pass; the setting rides on the function because the Data API resets sessions.
-- `k` is bigint because the Data API binds numbers as bigint.
CREATE FUNCTION nearest_public_image_works(q halfvec(1024), k bigint, filters jsonb)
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
  SELECT DISTINCT ON (c.work_id) c.work_id, c.file_set_id, c.distance
  FROM candidates AS c
  ORDER BY c.work_id, c.distance, c.file_set_id
$$;
