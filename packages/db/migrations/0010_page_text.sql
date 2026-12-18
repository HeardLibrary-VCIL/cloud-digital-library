CREATE TABLE "page_texts" (
	"page_id" uuid PRIMARY KEY NOT NULL,
	"file_set_id" uuid NOT NULL,
	"page" integer NOT NULL,
	"engine" text NOT NULL,
	"text" text NOT NULL,
	"words" jsonb NOT NULL,
	"confidence" real,
	"raw_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_texts_file_set_page_unique" UNIQUE("file_set_id","page"),
	CONSTRAINT "page_texts_engine_check" CHECK ("page_texts"."engine" in ('pdf:text-layer', 'textract:DetectDocumentText')),
	CONSTRAINT "page_texts_page_check" CHECK ("page_texts"."page" >= 1)
);
--> statement-breakpoint
ALTER TABLE "page_texts" ADD CONSTRAINT "page_texts_page_id_file_set_derivatives_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."file_set_derivatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_texts" ADD CONSTRAINT "page_texts_file_set_id_file_sets_id_fk" FOREIGN KEY ("file_set_id") REFERENCES "public"."file_sets"("id") ON DELETE cascade ON UPDATE no action;