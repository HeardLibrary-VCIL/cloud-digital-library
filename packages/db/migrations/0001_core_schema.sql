CREATE TABLE "coded_terms" (
	"scheme" text NOT NULL,
	"id" text NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"description" text,
	"position" integer NOT NULL,
	"deprecated" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coded_terms_scheme_id_pk" PRIMARY KEY("scheme","id"),
	CONSTRAINT "coded_terms_scheme_check" CHECK ("coded_terms"."scheme" in ('rights_statement', 'license', 'marc_relator'))
);
--> statement-breakpoint
CREATE TABLE "collection_works" (
	"collection_id" uuid NOT NULL,
	"work_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_works_collection_id_work_id_pk" PRIMARY KEY("collection_id","work_id")
);
--> statement-breakpoint
CREATE TABLE "collections" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"published" boolean DEFAULT false NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"featured" boolean DEFAULT false NOT NULL,
	"representative_work_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_by" text,
	CONSTRAINT "collections_slug_unique" UNIQUE("slug"),
	CONSTRAINT "collections_visibility_check" CHECK ("collections"."visibility" in ('public', 'institution', 'private')),
	CONSTRAINT "collections_slug_check" CHECK ("collections"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "file_set_steps" (
	"file_set_id" uuid NOT NULL,
	"step" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"output" jsonb,
	"error" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_set_steps_file_set_id_step_pk" PRIMARY KEY("file_set_id","step"),
	CONSTRAINT "file_set_steps_step_check" CHECK ("file_set_steps"."step" in ('mime', 'digest', 'exif', 'master', 'pyramid', 'finalize')),
	CONSTRAINT "file_set_steps_status_check" CHECK ("file_set_steps"."status" in ('pending', 'running', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "file_sets" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"work_id" uuid NOT NULL,
	"role" text NOT NULL,
	"rank" integer NOT NULL,
	"accession_number" text NOT NULL,
	"label" text,
	"mime" text,
	"size" bigint,
	"sha256" text,
	"md5" text,
	"master_key" text,
	"pyramid_key" text,
	"width" integer,
	"height" integer,
	"exif" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_sets_accession_number_unique" UNIQUE("accession_number"),
	CONSTRAINT "file_sets_role_check" CHECK ("file_sets"."role" in ('A', 'P')),
	CONSTRAINT "file_sets_status_check" CHECK ("file_sets"."status" in ('pending', 'processing', 'complete', 'failed')),
	CONSTRAINT "file_sets_sha256_check" CHECK ("file_sets"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_sets_md5_check" CHECK ("file_sets"."md5" ~ '^[0-9a-f]{32}$'),
	CONSTRAINT "file_sets_size_check" CHECK ("file_sets"."size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ingest_batches" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"idempotency_key" text,
	"status" text DEFAULT 'created' NOT NULL,
	"label" text,
	"sheet_key" text,
	"report_key" text,
	"row_count" integer DEFAULT 0 NOT NULL,
	"ok_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"sfn_arn" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_by" text,
	CONSTRAINT "ingest_batches_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "ingest_batches_status_check" CHECK ("ingest_batches"."status" in ('created', 'validating', 'invalid', 'valid', 'approved', 'running', 'completed', 'completed_with_errors', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "ingest_rows" (
	"batch_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"data" jsonb NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"work_id" uuid,
	"file_set_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingest_rows_batch_id_row_number_pk" PRIMARY KEY("batch_id","row_number"),
	CONSTRAINT "ingest_rows_status_check" CHECK ("ingest_rows"."status" in ('pending', 'valid', 'invalid', 'processing', 'completed', 'failed')),
	CONSTRAINT "ingest_rows_row_number_check" CHECK ("ingest_rows"."row_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "outbox_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"aggregate" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "work_documents" (
	"work_id" uuid PRIMARY KEY NOT NULL,
	"doc" jsonb NOT NULL,
	"search" "tsvector" DEFAULT ''::tsvector NOT NULL,
	"facet_subjects" text[] DEFAULT '{}'::text[] NOT NULL,
	"facet_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"facet_genres" text[] DEFAULT '{}'::text[] NOT NULL,
	"facet_languages" text[] DEFAULT '{}'::text[] NOT NULL,
	"facet_collections" text[] DEFAULT '{}'::text[] NOT NULL,
	"year_start" integer,
	"year_end" integer,
	"is_public" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_documents_year_range_check" CHECK ("work_documents"."year_start" <= "work_documents"."year_end")
);
--> statement-breakpoint
CREATE TABLE "work_revisions" (
	"work_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	CONSTRAINT "work_revisions_work_id_version_pk" PRIMARY KEY("work_id","version")
);
--> statement-breakpoint
CREATE TABLE "works" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"accession_number" text NOT NULL,
	"work_type" text DEFAULT 'image' NOT NULL,
	"behavior" text,
	"mods" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"profile_version" text NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"representative_file_set_id" uuid,
	"source_mods_key" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_by" text,
	CONSTRAINT "works_accession_number_unique" UNIQUE("accession_number"),
	CONSTRAINT "works_work_type_check" CHECK ("works"."work_type" in ('image', 'audio', 'video', 'document')),
	CONSTRAINT "works_behavior_check" CHECK ("works"."behavior" in ('individuals', 'paged', 'continuous')),
	CONSTRAINT "works_visibility_check" CHECK ("works"."visibility" in ('public', 'institution', 'private'))
);
--> statement-breakpoint
ALTER TABLE "collection_works" ADD CONSTRAINT "collection_works_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_works" ADD CONSTRAINT "collection_works_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_representative_work_id_fk" FOREIGN KEY ("representative_work_id") REFERENCES "public"."works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_set_steps" ADD CONSTRAINT "file_set_steps_file_set_id_file_sets_id_fk" FOREIGN KEY ("file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_sets" ADD CONSTRAINT "file_sets_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_rows" ADD CONSTRAINT "ingest_rows_batch_id_ingest_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."ingest_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_rows" ADD CONSTRAINT "ingest_rows_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_rows" ADD CONSTRAINT "ingest_rows_file_set_id_file_sets_id_fk" FOREIGN KEY ("file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_documents" ADD CONSTRAINT "work_documents_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_revisions" ADD CONSTRAINT "work_revisions_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "works" ADD CONSTRAINT "works_representative_file_set_id_fk" FOREIGN KEY ("representative_file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coded_terms_scheme_position_idx" ON "coded_terms" USING btree ("scheme","position");--> statement-breakpoint
CREATE INDEX "collection_works_work_id_idx" ON "collection_works" USING btree ("work_id");--> statement-breakpoint
CREATE INDEX "collection_works_position_idx" ON "collection_works" USING btree ("collection_id","position");--> statement-breakpoint
CREATE INDEX "file_sets_work_id_role_rank_idx" ON "file_sets" USING btree ("work_id","role","rank");--> statement-breakpoint
CREATE INDEX "ingest_batches_created_at_idx" ON "ingest_batches" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ingest_rows_batch_id_status_idx" ON "ingest_rows" USING btree ("batch_id","status");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" USING btree ("id") WHERE "outbox"."done_at" is null;--> statement-breakpoint
CREATE INDEX "work_documents_search_idx" ON "work_documents" USING gin ("search");--> statement-breakpoint
CREATE INDEX "work_documents_facet_subjects_idx" ON "work_documents" USING gin ("facet_subjects");--> statement-breakpoint
CREATE INDEX "work_documents_facet_names_idx" ON "work_documents" USING gin ("facet_names");--> statement-breakpoint
CREATE INDEX "work_documents_facet_genres_idx" ON "work_documents" USING gin ("facet_genres");--> statement-breakpoint
CREATE INDEX "work_documents_facet_languages_idx" ON "work_documents" USING gin ("facet_languages");--> statement-breakpoint
CREATE INDEX "work_documents_facet_collections_idx" ON "work_documents" USING gin ("facet_collections");--> statement-breakpoint
CREATE INDEX "work_documents_year_idx" ON "work_documents" USING btree ("year_start","year_end");--> statement-breakpoint
CREATE INDEX "work_documents_public_idx" ON "work_documents" USING btree ("work_id") WHERE "work_documents"."is_public";