ALTER TABLE "free_audit_claims" DROP CONSTRAINT "free_audit_claims_user_id_unique";--> statement-breakpoint
ALTER TABLE "free_audit_claims" DROP CONSTRAINT "free_audit_claims_domain_unique";--> statement-breakpoint
ALTER TABLE "free_audit_claims" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "free_audit_claims_user_id_active" ON "free_audit_claims" USING btree ("user_id") WHERE "free_audit_claims"."released_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "free_audit_claims_domain_active" ON "free_audit_claims" USING btree ("domain") WHERE "free_audit_claims"."released_at" is null;