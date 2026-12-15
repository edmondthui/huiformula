CREATE TABLE "article_cap_uses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"article_id" uuid,
	"counted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "article_cap_uses" ADD CONSTRAINT "article_cap_uses_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "article_cap_uses_site_counted_idx" ON "article_cap_uses" USING btree ("site_id","counted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "article_cap_uses_article_uq" ON "article_cap_uses" USING btree ("article_id");--> statement-breakpoint
-- Articles already counted before this table existed keep their slot.
INSERT INTO "article_cap_uses" ("site_id", "article_id", "counted_at") SELECT "site_id", "id", "counts_toward_cap_at" FROM "articles" WHERE "counts_toward_cap_at" IS NOT NULL;
