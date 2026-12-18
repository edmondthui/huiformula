import { buttonVariants } from "@/components/ui/button";
import { PLANS, type Interval, type PlanId } from "@/lib/billing/plans";

/**
 * A store's HUI plan is billed by Shopify: these are the only plan words and links HUI shows for a
 * Shopify-connected site. No price, no Stripe link, no upgrade button of HUI's own.
 */
export const SHOPIFY_PLAN_LAST_STEP = "Last step: choose your HUI plan. Shopify adds it to your Shopify bill.";
export const SHOPIFY_NO_PLAN = "No HUI plan on this store yet. HUI can't change this store until you choose one.";
/** Where an account's plan is billed when a store carries it (the billing page and the plan picker). */
export const shopifyBilledThrough = (store: string) => `Billed through Shopify in ${store}`;
/** Before any charge: the store a new plan would be billed through. */
export const shopifyWillBillThrough = (store: string) => `You'll be billed through Shopify in ${store}.`;
/** The picker for an account on paid time left (a remainder) with a store to bill a new plan in. */
export const shopifyNewPlanAfterRemainder = (date: string, store: string) => `Your plan runs until ${date}. A new plan in ${store} starts, and is charged, today.`;
/** The account is on the Shopify route but HUI is installed in none of its linked stores, so no charge can be made. */
export const SHOPIFY_NO_STORE_INSTALLED = "Install HUI in a Shopify store to choose a plan.";
/** A development store's charge is a test charge: Shopify never bills it. */
export const SHOPIFY_TEST_CHARGE = "Test charge: this development store is not billed.";
/** HUI's own plan picker: every plan button goes there (spec D10); there is no per-store plan page. */
export const PLAN_PICKER_PATH = "/dashboard/billing/plan";
/** The picker with the card plan's tier and interval preselected, to move the plan to Shopify (spec D2). */
export const movePlanHref = (tier: PlanId, interval: Interval) => `${PLAN_PICKER_PATH}?move=1&plan=${tier}&interval=${interval}`;
export const MOVE_PLAN_LABEL = "Move your plan to Shopify";
/** The billing store's plan line. */
export const shopifyPlanBilling = (tier: PlanId) => `${PLANS[tier].name} plan, billed through Shopify`;
/** Another of the account's stores bills the plan. */
export const shopifyPlanCovered = (tier: PlanId, store: string) => `Covered by your ${PLANS[tier].name} plan, billed in ${store}`;
/** The account's plan is billed by card (Stripe): HUI writes to the store only once it moves to Shopify. */
export const shopifyMovePlan = (tier: PlanId) =>
  `Your ${PLANS[tier].name} plan is billed by card. To apply fixes to this store, move your plan to Shopify. Your card plan then ends at the end of its period.`;

/**
 * Shopify's plan page for the store, in the same tab (a standalone app: nothing to break out of).
 * `active`: "Change plan in Shopify"; else "Choose a plan in Shopify". Nothing when there is no address.
 */
export function ShopifyPlanLink({ href, active, variant = "outline" }: { href: string | null; active: boolean; variant?: "default" | "outline" | "link" }) {
  if (!href) return null;
  const label = active ? "Change plan in Shopify" : "Choose a plan in Shopify";
  return variant === "link" ? (
    <a href={href} className="font-medium text-accent-400 underline-offset-4 hover:underline">{label}</a>
  ) : (
    <a href={href} className={buttonVariants({ variant, size: "sm" })}>{label}</a>
  );
}
