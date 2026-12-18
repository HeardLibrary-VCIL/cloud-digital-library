-- Hand-written (ADR 0048): the image-match functions never scan a table sequentially, so the
-- planner cannot pick an exact scan of every image vector over the HNSW index. Its choice
-- between them is not monotonic in the corpus size: on demo, ef_search 400 got the exact scan at
-- 200k images, 800 got it at ~320-345k during the 500k ingest (~1.1 s for every image search),
-- and 800 got the index again at 500k. A selective filter keeps its exact plan over the
-- matching works, which reads work_documents through a facet's GIN index and their images
-- through content_embeddings_work_id_idx, no sequential scan. Only these two functions run with
-- the setting; their bodies and hnsw settings (iterative scan, ef_search 800) are unchanged.
ALTER FUNCTION nearest_public_image_matches(halfvec(1024), bigint, jsonb) SET enable_seqscan = off;
--> statement-breakpoint
ALTER FUNCTION nearest_public_image_matches_3072(halfvec(3072), bigint, jsonb) SET enable_seqscan = off;
