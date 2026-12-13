import { defineConfig } from "@trigger.dev/sdk";
import { syncEnvVars } from "@trigger.dev/build/extensions/core";

// Worker env vars copied from the deploying shell's environment (see docs/runbook-deploy.md).
// Only names listed here are sent; unset ones are skipped.
const WORKER_ENV = [
  "DATABASE_URL",
  "BETTER_AUTH_URL",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "EMAIL_REPLY_TO",
  "HUI_MASTER_KEY",
  "HUI_FREE_PROVIDER",
  "HUI_FREE_MODEL",
  "HUI_FREE_API_KEY",
  "HUI_FREE_BASE_URL",
  "HUI_FREE_DAILY_TOKEN_CAP",
  "PAGESPEED_API_KEY",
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
