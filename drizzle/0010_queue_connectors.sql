CREATE TABLE "ai_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"writer_model" text,
	"base_url" text,
	"key_enc" text NOT NULL,
	"key_last4" text NOT NULL,
	"monthly_token_cap" integer,
	"validated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_credentials_account_id_unique" UNIQUE("account_id")
);
--> statement-breakpoint
CREATE TABLE "change_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"type" text NOT NULL,
	"target" jsonb NOT NULL,
	"target_key" text NOT NULL,
	"current_value" text,
	"proposed_value" text NOT NULL,
	"reason" text NOT NULL,
	"finding_code" text,
	"source_run_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"mode" text NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"pre_change_value" text,
	"applied_value" text,
	"error" text,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"marked_done_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"status" text NOT NULL,
	"wp_url" text NOT NULL,
	"wp_user" text NOT NULL,
	"secret_enc" text NOT NULL,
	"plugin_version" text,
	"seo_plugin" text,
	"capabilities" jsonb NOT NULL,
	"last_checked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connections_site_id_unique" UNIQUE("site_id")
);
--> statement-breakpoint
CREATE TABLE "site_settings" (
	"site_id" uuid PRIMARY KEY NOT NULL,
	"auto_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "change_items" ADD CONSTRAINT "change_items_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change_items" ADD CONSTRAINT "change_items_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_settings" ADD CONSTRAINT "site_settings_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "change_items_pending_uq" ON "change_items" USING btree ("site_id","target_key","type") WHERE "change_items"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "change_items_site_status_idx" ON "change_items" USING btree ("site_id","status");