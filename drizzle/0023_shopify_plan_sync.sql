CREATE TABLE "shopify_created_charges" (
	"id" text PRIMARY KEY NOT NULL,
	"shop_domain" text NOT NULL,
	"plan" text NOT NULL,
	"interval" text NOT NULL,
	"replacement_behavior" text NOT NULL,
	"seen_active_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shopify_plan_remainders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"shop_domain" text,
	"shop_name" text,
	"plan" text NOT NULL,
	"interval" text,
	"ends_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_interval" text;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_subscription_id" text;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_test" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_pending_subscription_id" text;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_pending_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_cancel_requested_id" text;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_bills_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shopify_installations" ADD COLUMN "billing_duplicate_id" text;--> statement-breakpoint
ALTER TABLE "shopify_created_charges" ADD CONSTRAINT "shopify_created_charges_shop_fk" FOREIGN KEY ("shop_domain") REFERENCES "public"."shopify_installations"("shop_domain") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shopify_created_charges_shop_idx" ON "shopify_created_charges" USING btree ("shop_domain");--> statement-breakpoint
CREATE INDEX "shopify_plan_remainders_account_idx" ON "shopify_plan_remainders" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shopify_plan_remainders_account_shop_uq" ON "shopify_plan_remainders" USING btree ("account_id","shop_domain");