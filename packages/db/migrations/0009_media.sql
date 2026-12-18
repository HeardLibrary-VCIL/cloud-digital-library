CREATE TABLE "file_set_derivatives" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v7() NOT NULL,
	"file_set_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"language" text,
	"key" text NOT NULL,
	"mime" text,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"size" bigint,
	"label" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attributes" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_set_derivatives_unique" UNIQUE NULLS NOT DISTINCT("file_set_id","kind","seq","language"),
	CONSTRAINT "file_set_derivatives_kind_check" CHECK ("file_set_derivatives"."kind" in ('page', 'hls', 'captions', 'download')),
	CONSTRAINT "file_set_derivatives_status_check" CHECK ("file_set_derivatives"."status" in ('pending', 'complete', 'failed')),
	CONSTRAINT "file_set_derivatives_seq_check" CHECK ("file_set_derivatives"."seq" >= 0)
);
--> statement-breakpoint
ALTER TABLE "file_set_steps" DROP CONSTRAINT "file_set_steps_step_check";--> statement-breakpoint
ALTER TABLE "file_sets" ADD COLUMN "media_kind" text;--> statement-breakpoint
ALTER TABLE "file_sets" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "file_sets" ADD COLUMN "page_count" integer;--> statement-breakpoint
ALTER TABLE "file_sets" ADD COLUMN "media" jsonb;--> statement-breakpoint
ALTER TABLE "file_set_derivatives" ADD CONSTRAINT "file_set_derivatives_file_set_id_file_sets_id_fk" FOREIGN KEY ("file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_set_steps" ADD CONSTRAINT "file_set_steps_step_check" CHECK ("file_set_steps"."step" in ('mime', 'digest', 'exif', 'master', 'pyramid', 'probe', 'transcode', 'poster', 'pages', 'text', 'finalize'));--> statement-breakpoint
ALTER TABLE "file_sets" ADD CONSTRAINT "file_sets_media_kind_check" CHECK ("file_sets"."media_kind" in ('image', 'video', 'audio', 'pdf', 'other'));--> statement-breakpoint
ALTER TABLE "file_sets" ADD CONSTRAINT "file_sets_duration_ms_check" CHECK ("file_sets"."duration_ms" > 0);--> statement-breakpoint
ALTER TABLE "file_sets" ADD CONSTRAINT "file_sets_page_count_check" CHECK ("file_sets"."page_count" > 0);--> statement-breakpoint
-- Hand-written: the media kind of file sets ingested before S16, as finalize now records it
-- (`mediaKindOf` in @cdl/ingest).
UPDATE "file_sets" SET "media_kind" = CASE
	WHEN "mime" LIKE 'image/%' THEN 'image'
	WHEN "mime" LIKE 'video/%' THEN 'video'
	WHEN "mime" LIKE 'audio/%' THEN 'audio'
	WHEN "mime" = 'application/pdf' THEN 'pdf'
	ELSE 'other'
END
WHERE "mime" IS NOT NULL AND "media_kind" IS NULL;
