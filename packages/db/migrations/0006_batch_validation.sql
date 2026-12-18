ALTER TABLE "ingest_rows" DROP CONSTRAINT "ingest_rows_row_number_check";--> statement-breakpoint
ALTER TABLE "ingest_batches" ADD COLUMN "issues" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ingest_batches" ADD COLUMN "validated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ingest_batches" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ingest_batches" ADD COLUMN "approved_by" text;--> statement-breakpoint
ALTER TABLE "ingest_rows" ADD CONSTRAINT "ingest_rows_row_number_check" CHECK ("ingest_rows"."row_number" >= 2);