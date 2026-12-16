import { and, asc, eq, ne } from "drizzle-orm";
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
import { shopifyPlanPageUrl } from "@/lib/billing/shopify-plan-url";
import { db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { ChangePlanForm } from "@/components/billing/change-plan-form";
import { ShopifyPlanLink, SHOPIFY_BILLED } from "@/components/site/shopify-plan";

const CTA = "inline-flex h-10 items-center rounded-full bg-fog-100 px-5 text-sm font-semibold text-ink-950 transition-colors duration-150 hover:bg-fog-200";
const CARD = "rounded-2xl border border-ink-700 bg-ink-900 px-5 py-6 sm:px-6";
const TITLE = "text-2xl font-semibold leading-tight tracking-[-0.02em] sm:text-[1.75rem]";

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
    <div className="flex justify-between gap-4 py-3">
      <dt className="text-sm text-fog-400">{label}</dt>
      <dd className="text-right text-sm font-medium text-fog-100">{children}</dd>
    </div>
  );
}

/** The account's sites linked to a Shopify store: billed by Shopify, outside the Stripe plan's site count. */
async function shopifyBilledSites(accountId: string) {
  const rows = await db
    .select({ id: sites.id, domain: sites.domain, shopDomain: connections.shopDomain, billingStatus: shopifyInstallations.billingStatus })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .leftJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(and(eq(sites.accountId, accountId), eq(connections.platform, "shopify"), ne(connections.status, "disconnected")))
    .orderBy(asc(sites.createdAt), asc(sites.id));
  return rows.map((r) => ({ id: r.id, domain: r.domain, active: r.billingStatus === "active", planUrl: r.shopDomain ? shopifyPlanPageUrl(r.shopDomain) : null }));
}

function ShopifyBilled({ rows }: { rows: Awaited<ReturnType<typeof shopifyBilledSites>> }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label={SHOPIFY_BILLED} className={CARD}>
      <h2 className="text-lg font-semibold tracking-[-0.01em]">Shopify stores</h2>
      <p className="mt-1 text-sm text-fog-400">Each store pays for its own site on its Shopify bill. These sites don&apos;t count toward a HUI plan.</p>
      <ul className="mt-4 divide-y divide-ink-700/80 border-y border-ink-700/80">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <span className="text-sm font-medium text-fog-100">{r.domain}</span>
            <span className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-fog-400">{SHOPIFY_BILLED}</span>
              <ShopifyPlanLink href={r.planUrl} active={r.active} />
            </span>
          </li>
        ))}
      </ul>
    </section>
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
  const [entitlement, shopifySites] = await Promise.all([getAccountEntitlement(db, user), shopifyBilledSites(user.id)]);
  const withShopify = (main: React.ReactNode) => (
    <div className="space-y-6">
      {main}
      <ShopifyBilled rows={shopifySites} />
    </div>
  );

  if (entitlement.source === "beta") {
    return withShopify(
      <section className={CARD}>
        <h1 className={TITLE}>Billing</h1>
        <p className="mt-2 text-sm text-fog-400">You&apos;re in the HUI beta. No billing needed.</p>
      </section>,
    );
  }

  const sub = await currentAccessSubscription(db, user.id);

  if (!sub) {
    return withShopify(
      <section className={CARD}>
        <h1 className={TITLE}>Billing</h1>
        <p className="mt-2 text-sm text-fog-400">You don&apos;t have a plan yet.</p>
        <Link href="/pricing" className={`mt-4 ${CTA}`}>
          Choose a plan
        </Link>
      </section>,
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
  return withShopify(
    <section className={CARD}>
      <h1 className={TITLE}>Billing</h1>
      {notice ? (
        <p role="status" className="mt-3 rounded-xl border border-sky-400/20 bg-sky-400/[0.06] px-4 py-3 text-sm text-fog-200">
          {notice}
        </p>
      ) : null}
      {paymentFailed ? (
        <div role="alert" className="mt-3 rounded-xl border border-rose-400/25 bg-rose-400/[0.07] px-4 py-3 text-sm text-fog-200">
          <p>Your payment didn&apos;t go through, so your plan didn&apos;t change. Update your payment method and try again.</p>
          <form action={openBillingPortal} className="mt-2">
            <button type="submit" className="font-medium text-accent-400 underline-offset-4 hover:underline">
              Update payment method
            </button>
          </form>
        </div>
      ) : null}
      <dl className="mt-5 divide-y divide-ink-700/80 border-y border-ink-700/80">
        <Row label="Plan">{PLANS[sub.plan].name}</Row>
        <Row label="Billed">{sub.interval === "year" ? "Annual" : "Monthly"}</Row>
        <Row label="Status">
          <span className={sub.status === "past_due" ? "text-rose-300" : "text-emerald-300"}>{STATUS_LABEL[sub.status] ?? sub.status}</span>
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
    </section>,
  );
}
