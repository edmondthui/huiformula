CREATE TABLE "shopify_installations" (
	"shop_domain" text PRIMARY KEY NOT NULL,
	"shop_gid" text,
	"shop_name" text,
	"shop_primary_host" text,
	"app_id" text NOT NULL,
	"scopes" text,
	"status" text NOT NULL,
	"access_enc" text DEFAULT '' NOT NULL,
	"refresh_enc" text,
	"token_expires_at" timestamp with time zone,
	"refresh_expires_at" timestamp with time zone,
	"installed_at" timestamp with time zone NOT NULL,
	"uninstalled_at" timestamp with time zone,
	"last_error" text,
	"billing_plan" text,
	"billing_status" text DEFAULT 'none' NOT NULL,
	"billing_checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shopify_webhook_events" (
	"id" text PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"shop_domain" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "articles" ALTER COLUMN "wp_post_id" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "articles" ALTER COLUMN "category_id" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "connections" ALTER COLUMN "wp_url" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "connections" ALTER COLUMN "wp_user" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "shop_domain" text;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "connected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_settings" ADD COLUMN "storefront_password_enc" text;--> statement-breakpoint
CREATE UNIQUE INDEX "connections_shop_uq" ON "connections" USING btree ("shop_domain") WHERE platform = 'shopify' and status <> 'disconnected';