/**
 * The plan-link values client components may load: no database, no Shopify code. The destination
 * itself is worked out on the server (`planDestination`).
 */
import type { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";

/** HUI's own plan picker (spec D10): every plan button goes there. */
export const PLAN_PICKER_PATH = "/dashboard/billing/plan";
/** The public pricing page: where the Stripe route starts. */
export const PRICING_PATH = "/pricing";

/** Where "choose a plan" leads an account: always a path on HUI, never with a query string. */
export type PlanDestination =
  | { route: "stripe"; href: typeof PRICING_PATH }
  | { route: "shopify"; href: typeof PLAN_PICKER_PATH | typeof SHOPIFY_LINK_PATH };

/** One set of labels for both routes. */
export const PLAN_LINK_LABEL = { choose: "Choose a plan", see: "See plans", upgrade: "Upgrade to add more" } as const;

/**
 * Links about a plan the account has or had (Reactivate, Upgrade): HUI's picker (or the link page)
 * on the Shopify route; on the Stripe route the Billing page, which holds the card plan's controls.
 */
export function billingHref(destination: PlanDestination | undefined): string {
  return destination?.route === "shopify" ? destination.href : "/dashboard/billing";
}
