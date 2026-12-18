-- Hand-written: pgvector (0.8.1 on Aurora PostgreSQL 17.9 and in PGlite) for content embeddings
-- (S14a, ADR 0040). It must exist before the halfvec column below.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "content_embeddings" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "content_embeddings_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"work_id" uuid NOT NULL,
	"file_set_id" uuid NOT NULL,
	"page" integer,
	"seq" integer DEFAULT 0 NOT NULL,
	"kind" text NOT NULL,
	"model" text NOT NULL,
	"recipe" text NOT NULL,
	"content_hash" text NOT NULL,
	"embedding" halfvec,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_embeddings_unique" UNIQUE NULLS NOT DISTINCT("file_set_id","page","seq","kind","model"),
	CONSTRAINT "content_embeddings_kind_check" CHECK ("content_embeddings"."kind" in ('image', 'page-text')),
	CONSTRAINT "content_embeddings_page_check" CHECK ("content_embeddings"."page" >= 1),
	CONSTRAINT "content_embeddings_seq_check" CHECK ("content_embeddings"."seq" >= 0),
	CONSTRAINT "content_embeddings_outcome_check" CHECK (("content_embeddings"."embedding" is null) <> ("content_embeddings"."error" is null))
);
--> statement-breakpoint
ALTER TABLE "content_embeddings" ADD CONSTRAINT "content_embeddings_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_embeddings" ADD CONSTRAINT "content_embeddings_file_set_id_file_sets_id_fk" FOREIGN KEY ("file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_embeddings_work_id_idx" ON "content_embeddings" USING btree ("work_id");
--> statement-breakpoint
-- Hand-written: one partial HNSW index per (kind, model) that searches use, on the column cast to
-- that model's dimension (pgvector's expression and partial indexing for mixed dimensions).
CREATE INDEX "content_embeddings_image_nova_mme_1024_hnsw" ON "content_embeddings"
  USING hnsw (("embedding"::halfvec(1024)) halfvec_cosine_ops)
  WHERE "kind" = 'image' AND "model" = 'nova-mme-1024';
--> statement-breakpoint
-- Hand-written: the public images nearest to a query vector, nearest first, for search (S14b).
-- HNSW returns at most hnsw.ef_search candidates before the visibility filter, so a selective
-- filter would return too few rows; iterative scans keep going until k rows pass. The setting
-- rides on the function so one Data API statement carries it (the Data API resets sessions).
-- `k` is bigint because the Data API binds numbers as bigint.
-- relaxed_order may return candidates slightly out of order, hence the final sort.
CREATE FUNCTION nearest_public_images(q halfvec(1024), k bigint)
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
    ORDER BY e.embedding::halfvec(1024) <=> q
    LIMIT k
  )
  SELECT work_id, file_set_id, distance FROM candidates ORDER BY distance, file_set_id
$$;
