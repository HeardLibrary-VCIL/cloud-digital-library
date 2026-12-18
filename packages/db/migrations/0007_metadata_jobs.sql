CREATE TABLE "exports" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"format" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"selection" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"work_count" integer DEFAULT 0 NOT NULL,
	"processed_count" integer DEFAULT 0 NOT NULL,
	"result_key" text,
	"result_size" bigint,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_by" text,
	CONSTRAINT "exports_format_check" CHECK ("exports"."format" in ('csv', 'mods')),
	CONSTRAINT "exports_status_check" CHECK ("exports"."status" in ('queued', 'running', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "metadata_import_rows" (
	"import_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"status" text NOT NULL,
	"work_id" uuid,
	"accession_number" text,
	"expected_version" integer,
	"new_version" integer,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metadata_import_rows_import_id_row_number_pk" PRIMARY KEY("import_id","row_number"),
	CONSTRAINT "metadata_import_rows_status_check" CHECK ("metadata_import_rows"."status" in ('valid', 'unchanged', 'invalid', 'updated', 'failed')),
	CONSTRAINT "metadata_import_rows_row_number_check" CHECK ("metadata_import_rows"."row_number" >= 2)
);
--> statement-breakpoint
CREATE TABLE "metadata_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"label" text,
	"row_count" integer DEFAULT 0 NOT NULL,
	"updated_count" integer DEFAULT 0 NOT NULL,
	"unchanged_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"started_by" text,
	"finished_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_by" text,
	CONSTRAINT "metadata_imports_status_check" CHECK ("metadata_imports"."status" in ('created', 'validating', 'invalid', 'applying', 'completed', 'completed_with_errors', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "metadata_import_rows" ADD CONSTRAINT "metadata_import_rows_import_id_metadata_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."metadata_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metadata_import_rows" ADD CONSTRAINT "metadata_import_rows_work_id_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "metadata_import_rows_import_id_status_idx" ON "metadata_import_rows" USING btree ("import_id","status");