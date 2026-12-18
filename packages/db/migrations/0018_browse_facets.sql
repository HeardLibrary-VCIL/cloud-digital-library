CREATE TABLE "browse_facet_counts" (
	"scope" text NOT NULL,
	"facet" text NOT NULL,
	"value" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "browse_facet_counts_scope_facet_value_pk" PRIMARY KEY("scope","facet","value")
);
--> statement-breakpoint
CREATE TABLE "browse_facets" (
	"scope" text PRIMARY KEY NOT NULL,
	"refreshed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "work_documents_date_sort_idx" ON "work_documents" USING btree (coalesce("year_start", "year_end", 2147483647),"title_sort","work_id") WHERE "work_documents"."is_public";--> statement-breakpoint
CREATE INDEX "work_documents_date_desc_sort_idx" ON "work_documents" USING btree (coalesce(-"year_end", -"year_start", 2147483647),"title_sort","work_id") WHERE "work_documents"."is_public";--> statement-breakpoint
CREATE INDEX "works_created_at_idx" ON "works" USING btree ("created_at","id");