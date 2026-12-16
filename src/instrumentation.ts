import { warnShopifyEnvOnce } from "@/lib/connectors/shopify-env";

/** Runs once when a server instance starts: deploy-time configuration warnings (names only, never values). */
export function register() {
  warnShopifyEnvOnce(process.env, "web");
}
