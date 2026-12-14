import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { openBillingPortal } from "@/app/billing/actions";
import { getSessionUser } from "@/lib/auth/auth";
import { activeSiteCount } from "@/lib/billing/checkout";
import { currentAccessSubscription, getAccountEntitlement } from "@/lib/billing/entitlement";
import { extraSitesFor, PLANS, type PlanId } from "@/lib/billing/plans";
import { subscriptionHasFoundingDiscount } from "@/lib/billing/plan-change";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { db } from "@/lib/db/client";
import { ChangePlanForm } from "@/components/billing/change-plan-form";

const CTA = "inline-flex h-10 items-center rounded-full bg-cta px-5 text-sm font-semibold text-cta-foreground hover:bg-cta-hover";

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  trialing: "Trial",
  past_due: "Payment failed — update your card",
};

const formatDate = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

function siteUsage(plan: PlanId, activeSites: number): string {
  if (plan === "agency") {
    const extra = extraSitesFor("agency", activeSites);
    return extra > 0
      ? `${activeSites} sites (${PLANS.agency.includedSites} included + ${extra} extra)`
      : `${activeSites} sites (${PLANS.agency.includedSites} sites included)`;
  }
  return `${activeSites} of ${PLANS[plan].includedSites} ${PLANS[plan].includedSites === 1 ? "site" : "sites"}`;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium">{children}</dd>
    </div>
  );
}

/** Shown after "Change plan" redirects back (`?plan=`). */
const PLAN_NOTICE: Record<string, string> = {
  changed: "Your plan is changing. It can take a few seconds to show here.",
  unchanged: "You're already on that plan.",
  confirming: "We're confirming your plan change. Refresh in a minute.",
};

/**
 * /dashboard/billing: what the account pays for, read from the subscription mirror.
 * Session, DB and searchParams are request-time data: this runs only under the page's <Suspense>.
 */
export async function BillingOverview({ searchParams }: { searchParams?: Promise<{ plan?: string }> } = {}) {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const entitlement = await getAccountEntitlement(db, user);

  if (entitlement.source === "beta") {
    return (
      <section className="rounded-xl border bg-card px-5 py-8">
        <h1 className="font-heading text-2xl font-semibold">Billing</h1>
        <p className="mt-2 text-sm text-muted-foreground">You&apos;re in the HUI beta. No billing needed.</p>
      </section>
    );
  }

  const sub = await currentAccessSubscription(db, user.id);

  if (!sub) {
    return (
      <section className="rounded-xl border bg-card px-5 py-8">
        <h1 className="font-heading text-2xl font-semibold">Billing</h1>
        <p className="mt-2 text-sm text-muted-foreground">You don&apos;t have a plan yet.</p>
        <Link href="/pricing" className={`mt-4 ${CTA}`}>
          Choose a plan
        </Link>
      </section>
    );
  }

  const canChange = sub.status === "active" || sub.status === "trialing";
  const [activeSites, params, founding] = await Promise.all([
    activeSiteCount(db, user.id),
    searchParams ?? Promise.resolve({ plan: undefined }),
    // The founding discount is annual only, so only an annual owner can lose it by switching.
    canChange && sub.interval === "year" && isBillingConfigured() ? subscriptionHasFoundingDiscount(getStripe(), sub.id) : Promise.resolve(false),
  ]);
  const notice = params.plan ? PLAN_NOTICE[params.plan] : undefined;
  const paymentFailed = params.plan === "payment_failed";
  // A scheduled cancellation can end before the period does.
  const endsOn = sub.cancelAt ?? sub.currentPeriodEnd;
  return (
    <section className="rounded-xl border bg-card px-5 py-8">
      <h1 className="font-heading text-2xl font-semibold">Billing</h1>
      {notice ? (
        <p role="status" className="mt-2 text-sm">
          {notice}
        </p>
      ) : null}
      {paymentFailed ? (
        <div role="alert" className="mt-2 text-sm text-destructive">
          <p>Your payment didn&apos;t go through, so your plan didn&apos;t change. Update your payment method and try again.</p>
          <form action={openBillingPortal} className="mt-2">
            <button type="submit" className="underline underline-offset-4">
              Update payment method
            </button>
          </form>
        </div>
      ) : null}
      <dl className="mt-4 divide-y">
        <Row label="Plan">{PLANS[sub.plan].name}</Row>
        <Row label="Billed">{sub.interval === "year" ? "Annual" : "Monthly"}</Row>
        <Row label="Status">
          <span className={sub.status === "past_due" ? "text-destructive" : undefined}>{STATUS_LABEL[sub.status] ?? sub.status}</span>
        </Row>
        {sub.cancelAtPeriodEnd && endsOn ? (
          <Row label="Ends">Ends on {formatDate(endsOn)}</Row>
        ) : !sub.cancelAtPeriodEnd && sub.currentPeriodEnd ? (
          <Row label="Renews">Renews on {formatDate(sub.currentPeriodEnd)}</Row>
        ) : null}
        <Row label="Sites">{siteUsage(sub.plan, activeSites)}</Row>
      </dl>
      <form action={openBillingPortal} className="mt-6">
        <button type="submit" className={CTA}>
          Manage billing
        </button>
      </form>
      {canChange ? <ChangePlanForm plan={sub.plan} interval={sub.interval} founding={founding} /> : null}
    </section>
  );
}
