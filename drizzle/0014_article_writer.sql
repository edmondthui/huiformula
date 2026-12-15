CREATE TABLE "articles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"topic_id" uuid NOT NULL,
	"status" text NOT NULL,
	"interview_skipped" boolean DEFAULT false NOT NULL,
	"title" text,
	"slug" text,
	"meta_description" text,
	"html" text,
	"brief" jsonb,
	"checklist" jsonb,
	"run_id" uuid,
	"wp_post_id" integer,
	"wp_post_url" text,
	"error" text,
	"counts_toward_cap_at" timestamp with time zone,
	"ready_to_write_at" timestamp with time zone,
	"category_id" integer,
	"publish_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "interview_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"article_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_writing_profiles" (
	"site_id" uuid PRIMARY KEY NOT NULL,
	"voice" text DEFAULT '' NOT NULL,
	"story" text DEFAULT '' NOT NULL,
	"voice_built_at" timestamp with time zone,
	"owner_edited_at" timestamp with time zone,
	"full_since" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "article_id" uuid;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "interviews_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "article_language" text;--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "article_publish_status" text DEFAULT 'draft' NOT NULL;--> statement-breakpoint
ALTER TABLE "articles" ADD CONSTRAINT "articles_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "articles" ADD CONSTRAINT "articles_topic_id_article_topics_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."article_topics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "articles" ADD CONSTRAINT "articles_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_messages" ADD CONSTRAINT "interview_messages_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_writing_profiles" ADD CONSTRAINT "site_writing_profiles_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "articles_topic_uq" ON "articles" USING btree ("topic_id");--> statement-breakpoint
CREATE INDEX "articles_site_status_idx" ON "articles" USING btree ("site_id","status");--> statement-breakpoint
CREATE INDEX "interview_messages_article_idx" ON "interview_messages" USING btree ("article_id","created_at");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE no action ON UPDATE no action;