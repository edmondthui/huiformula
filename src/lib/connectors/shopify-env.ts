/**
 * The Shopify app's environment variables, and a startup check that names the ones a half-done
 * setup is missing. Above all `SHOPIFY_APP_HANDLE`: without it a linked store has no button to
 * choose its HUI plan in Shopify, and the Partner API plan check is off. Edge-safe (env only).
 */

/** Every Shopify variable HUI reads. See docs/runbook-deploy.md, "Plan 11 (Shopify)". */
export const SHOPIFY_ENV = [
  "SHOPIFY_CLIENT_ID",
  "SHOPIFY_CLIENT_SECRET",
  "SHOPIFY_APP_HANDLE",
  "SHOPIFY_APP_LISTING_URL",
  "SHOPIFY_PARTNER_ORG_ID",
  "SHOPIFY_PARTNER_APP_ID",
  "SHOPIFY_PARTNER_API_TOKEN",
] as const;

/** Empty until the App Store approves the listing, so never reported missing. */
const OPTIONAL = new Set<string>(["SHOPIFY_APP_LISTING_URL"]);

type Env = Record<string, string | undefined>;
const isSet = (env: Env, name: string) => (env[name]?.trim() ?? "") !== "";

/**
 * The required Shopify variables that are unset while at least one Shopify variable is set (a
 * deployment with none of them simply has no Shopify app). Names only, never values.
 */
export function missingShopifyEnv(env: Env = process.env): string[] {
  if (!SHOPIFY_ENV.some((name) => isSet(env, name))) return [];
  return SHOPIFY_ENV.filter((name) => !OPTIONAL.has(name) && !isSet(env, name));
}

let warned = false;

/** Logs the missing variables' names once per process (`where`: "web" or "worker"); never throws. */
export function warnShopifyEnvOnce(env: Env = process.env, where: "web" | "worker" = "web"): void {
  if (warned) return;
  const missing = missingShopifyEnv(env);
  if (missing.length === 0) return;
  warned = true;
  console.warn(`shopify env incomplete on ${where}: ${missing.join(", ")} not set`);
}
