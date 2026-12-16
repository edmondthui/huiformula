import { buttonVariants } from "@/components/ui/button";

/**
 * A store's HUI plan is billed by Shopify: these are the only plan words and links HUI shows for a
 * Shopify-connected site. No price, no Stripe link, no upgrade button of HUI's own.
 */
export const SHOPIFY_PLAN_LAST_STEP = "Last step: choose your HUI plan. Shopify adds it to your Shopify bill.";
export const SHOPIFY_NO_PLAN = "No HUI plan on this store yet. HUI can't change this store until you choose one.";
export const SHOPIFY_BILLED = "Billed by Shopify";
export const shopifyPlanLine = (handle: string | null) => `Plan: ${handle || "active"}, billed by Shopify`;

/**
 * Shopify's plan page for the store, in the same tab (a standalone app: nothing to break out of).
 * `active`: "Change plan in Shopify"; else "Choose a plan in Shopify". Nothing when there is no address.
 */
export function ShopifyPlanLink({ href, active, variant = "outline" }: { href: string | null; active: boolean; variant?: "default" | "outline" | "link" }) {
  if (!href) return null;
  const label = active ? "Change plan in Shopify" : "Choose a plan in Shopify";
  return variant === "link" ? (
    <a href={href} rel="noopener" className="font-medium text-accent-400 underline-offset-4 hover:underline">{label}</a>
  ) : (
    <a href={href} rel="noopener" className={buttonVariants({ variant, size: "sm" })}>{label}</a>
  );
}
