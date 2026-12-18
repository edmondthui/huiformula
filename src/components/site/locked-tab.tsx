import { Lock } from "lucide-react";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { billingHref, PLAN_LINK_LABEL, type PlanDestination } from "@/lib/billing/plan-links";
import { SHOPIFY_NO_PLAN } from "./shopify-plan";

export const LOCKED_COPY = "This is part of a paid plan.";

/**
 * Shown in place of a paid tab to a signed-in user without paid access. `destination`: where the
 * account chooses a plan (`planDestination`). `inactive`: they had a plan that ended, so offer
 * Reactivate. `store`: the site is linked to a Shopify store, which HUI can't change without a plan.
 */
export function LockedTab({ title, destination, inactive = false, store = false }: { title: string; destination: PlanDestination; inactive?: boolean; store?: boolean }) {
  const [copy, href, label] = store
    ? [SHOPIFY_NO_PLAN, destination.href, PLAN_LINK_LABEL.choose]
    : inactive
      ? [INACTIVE_COPY, billingHref(destination), "Reactivate"]
      : [LOCKED_COPY, destination.href, PLAN_LINK_LABEL.see];
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold tracking-[-0.01em]">{title}</h2>
      <div className="flex flex-col items-start gap-4 rounded-2xl border border-dashed border-ink-600 px-5 py-8 sm:px-8">
        <span className="flex size-9 items-center justify-center rounded-lg border border-ink-600 bg-ink-800 text-fog-300">
          <Lock aria-hidden className="size-4" />
        </span>
        <p className="max-w-xl text-sm text-fog-300">
          {copy}{" "}
          <Link href={href} className={buttonVariants({ variant: "default", size: "sm" })}>{label}</Link>
        </p>
      </div>
    </section>
  );
}
