import { Lock } from "lucide-react";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { ShopifyPlanLink, SHOPIFY_NO_PLAN } from "./shopify-plan";

export const LOCKED_COPY = "This is part of a paid plan.";

/**
 * Shown in place of a paid tab to a signed-in user without paid access. `inactive`: they had a plan
 * that ended, so offer Reactivate. `shopify`: the site is linked to a store without a HUI plan, which
 * is billed by Shopify: the store's plan page, never HUI's pricing or billing.
 */
export function LockedTab({ title, inactive = false, shopify }: { title: string; inactive?: boolean; shopify?: { planUrl: string | null } }) {
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold tracking-[-0.01em]">{title}</h2>
      <div className="flex flex-col items-start gap-4 rounded-2xl border border-dashed border-ink-600 px-5 py-8 sm:px-8">
        <span className="flex size-9 items-center justify-center rounded-lg border border-ink-600 bg-ink-800 text-fog-300">
          <Lock aria-hidden className="size-4" />
        </span>
        {shopify ? (
          <p className="max-w-xl text-sm text-fog-300">
            {SHOPIFY_NO_PLAN} <ShopifyPlanLink href={shopify.planUrl} active={false} variant="default" />
          </p>
        ) : (
          <p className="max-w-xl text-sm text-fog-300">
            {inactive ? INACTIVE_COPY : LOCKED_COPY}{" "}
            {inactive ? (
              <Link href="/dashboard/billing" className={buttonVariants({ variant: "default", size: "sm" })}>Reactivate</Link>
            ) : (
              <Link href="/pricing" className={buttonVariants({ variant: "default", size: "sm" })}>See plans</Link>
            )}
          </p>
        )}
      </div>
    </section>
  );
}
