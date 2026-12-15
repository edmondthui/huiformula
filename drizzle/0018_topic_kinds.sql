ALTER TABLE "article_topics" ADD COLUMN "kind" text DEFAULT 'new' NOT NULL;--> statement-breakpoint
ALTER TABLE "article_topics" ADD COLUMN "target_url" text;--> statement-breakpoint
ALTER TABLE "article_topics" ADD COLUMN "supports_url" text;--> statement-breakpoint
ALTER TABLE "article_topics" ADD COLUMN "target_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "article_topics_one_improve_per_page_uq" ON "article_topics" USING btree ("site_id","target_key") WHERE "article_topics"."kind" = 'improve' and "article_topics"."status" <> 'rejected';