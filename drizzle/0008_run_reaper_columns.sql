ALTER TABLE "runs" ADD COLUMN "spend_day" date;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "enqueued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "requeue_count" integer DEFAULT 0 NOT NULL;