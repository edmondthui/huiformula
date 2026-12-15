-- Before the index: fail all but the newest queued/running topics run of each site (fixed copy).
UPDATE "runs" SET "status" = 'failed', "error" = 'Topic suggestions didn''t finish. Try again.', "internal_error" = 'migration: duplicate active topics run', "finished_at" = now()
WHERE "type" = 'topics' AND "status" IN ('queued', 'running') AND "id" NOT IN (
  SELECT DISTINCT ON ("site_id") "id" FROM "runs"
  WHERE "type" = 'topics' AND "status" IN ('queued', 'running')
  ORDER BY "site_id", coalesce("started_at", "enqueued_at") DESC NULLS LAST, "id" DESC
);--> statement-breakpoint
CREATE UNIQUE INDEX "runs_topics_one_active_uq" ON "runs" USING btree ("site_id") WHERE "runs"."type" = 'topics' AND "runs"."status" IN ('queued', 'running');
