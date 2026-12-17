import { buttonVariants } from "@/components/ui/button";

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
/** The account is on the Shopify route but HUI is installed in none of its linked stores, so no charge can be made. */
export const SHOPIFY_NO_STORE_INSTALLED = "Install HUI in a Shopify store to choose a plan.";
/** A development store's charge is a test charge: Shopify never bills it. */
export const SHOPIFY_TEST_CHARGE = "Test charge: this development store is not billed.";
/** The card's plan line: the plan's name when Shopify gave one, else that a HUI plan is active. */
export const shopifyPlanLine = (handle: string | null) => (handle ? `Plan: ${handle}, billed by Shopify` : "HUI plan active, billed by Shopify");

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
