import { defineConfig } from "@trigger.dev/sdk";
import { syncEnvVars } from "@trigger.dev/build/extensions/core";

// Worker env vars copied from the deploying shell's environment (see docs/runbook-deploy.md).
// Only names listed here are sent; unset ones are skipped.
export const WORKER_ENV = [
  "DATABASE_URL",
  "BETTER_AUTH_URL",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "EMAIL_REPLY_TO",
  "HUI_MASTER_KEY",
  // Key rotation (src/lib/crypto/secrets.ts): extra keys as a ring, and the key id new encryptions use.
  // Keys set as HUI_MASTER_KEY_<KID> are not synced; use the ring for the worker.
  "HUI_MASTER_KEYS",
  "HUI_MASTER_KEY_CURRENT_KID",
  "HUI_FREE_PROVIDER",
  "HUI_FREE_MODEL",
  "HUI_FREE_API_KEY",
  "HUI_FREE_BASE_URL",
  "HUI_FREE_DAILY_TOKEN_CAP",
  // Per-account monthly token limit on HUI's key for paying accounts with no key of their own (src/lib/ai/credentials.ts).
  "HUI_HOUSE_MONTHLY_TOKEN_CAP",
  // isSiteEntitled() (src/lib/daily/entitlement.ts) gates daily runs on this list in the dispatcher.
  "HUI_BETA_EMAILS",
  "PAGESPEED_API_KEY",
  // gscClient() (src/lib/gsc/oauth.ts) reads the GSC_* pair first, then the shared sign-in pair; the worker refreshes tokens with it.
  "GSC_GOOGLE_CLIENT_ID",
  "GSC_GOOGLE_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  // sweepAgencyExtraSites() (src/lib/billing/site-limit.ts) syncs Agency extra-site quantities nightly from daily-loop-dispatch.
  "STRIPE_SECRET_KEY",
  // Shopify (src/lib/connectors/shopify-env.ts): the client pair refreshes store tokens (shopify-tokens.ts);
  // the Partner API four run the plan sweep in the daily prune (shopify-billing.ts). The listing URL is web-only.
  "SHOPIFY_CLIENT_ID",
  "SHOPIFY_CLIENT_SECRET",
  "SHOPIFY_APP_HANDLE",
  "SHOPIFY_PARTNER_ORG_ID",
  "SHOPIFY_PARTNER_APP_ID",
  "SHOPIFY_PARTNER_API_TOKEN",
] as const;

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF ?? "proj_kxmjvztuzgnfzokwgxiu",
  dirs: ["src/trigger"],
  maxDuration: 900,
  retries: {
    enabledInDev: false,
    default: { maxAttempts: 3, factor: 2, minTimeoutInMs: 1_000, maxTimeoutInMs: 30_000, randomize: true },
  },
  build: {
    extensions: [
      syncEnvVars(() =>
        WORKER_ENV.flatMap((name) => {
          const value = process.env[name];
          return value ? [{ name, value }] : [];
        }),
      ),
    ],
  },
});
