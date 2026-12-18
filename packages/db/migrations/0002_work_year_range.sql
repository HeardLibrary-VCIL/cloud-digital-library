ALTER TABLE "works" ADD COLUMN "year_start" integer;--> statement-breakpoint
ALTER TABLE "works" ADD COLUMN "year_end" integer;--> statement-breakpoint
ALTER TABLE "works" ADD CONSTRAINT "works_year_range_check" CHECK ("works"."year_start" <= "works"."year_end");