import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { openBillingPortal } from "@/app/billing/actions";
import { getSessionUser } from "@/lib/auth/auth";
import { activeSiteCount } from "@/lib/billing/checkout";
import { currentAccessSubscription, getAccountEntitlement, type SubscriptionRow } from "@/lib/billing/entitlement";
import { extraSitesFor, PLAN_RANK, PLANS, type Interval, type PlanId } from "@/lib/billing/plans";
import { planRoute } from "@/lib/billing/plan-route";
import { getShopifyAccountPlan } from "@/lib/billing/shopify-account-plan";
import { subscriptionHasFoundingDiscount } from "@/lib/billing/plan-change";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { db } from "@/lib/db/client";
import { shopifyInstallations } from "@/lib/db/schema";
import { ChangePlanForm } from "@/components/billing/change-plan-form";
import { shopifyBilledThrough, SHOPIFY_NO_STORE_INSTALLED, SHOPIFY_TEST_CHARGE } from "@/components/site/shopify-plan";

const CTA = "inline-flex h-10 items-center rounded-full bg-fog-100 px-5 text-sm font-semibold text-ink-950 transition-colors duration-150 hover:bg-fog-200";
const CARD = "rounded-2xl border border-ink-700 bg-ink-900 px-5 py-6 sm:px-6";
const TITLE = "text-2xl font-semibold leading-tight tracking-[-0.02em] sm:text-[1.75rem]";

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  trialing: "Trial",
  past_due: "Payment failed — update your card",
};

/** The card plan's status beside a Shopify plan (plain copy, no em dash). */
const CARD_STATUS_LABEL: Record<string, string> = { ...STATUS_LABEL, past_due: "Payment failed. Update your card." };

const CARD_TITLE = "text-lg font-semibold tracking-[-0.01em]";

/** A notice after a redirect back (`?plan=`). */
function Notice({ text }: { text?: string }) {
  return text ? (
    <p role="status" className="mt-3 rounded-xl border border-sky-400/20 bg-sky-400/[0.06] px-4 py-3 text-sm text-fog-200">
      {text}
    </p>
  ) : null;
}

/** HUI's own plan picker (spec D10). */
const PLAN_PICKER = "/dashboard/billing/plan";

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

type ShopifyAccountPlan = NonNullable<Awaited<ReturnType<typeof getShopifyAccountPlan>>>;

const storeName = (s: { shopDomain: string; shopName: string | null }) => s.shopName || s.shopDomain;
const billedEvery = (i: Interval) => (i === "year" ? "annually" : "monthly");

/** The billing store's stored cycle end (`currentPeriodEnd` from HUI's last Admin API read); null for a remainder or when Shopify gave none. */
async function shopifyCycleEnd(plan: ShopifyAccountPlan): Promise<Date | null> {
  if (plan.billing.source !== "store") return null;
  const [row] = await db
    .select({ end: shopifyInstallations.billingPeriodEnd })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, plan.billing.shopDomain));
  return row?.end ?? null;
}

/**
 * What the account has now: on a waiting downgrade, the remainder kept above the store's lower
 * charge (on a same-tier annual-to-monthly change the live charge sorts first, so look for it).
 */
function planNow(plan: ShopifyAccountPlan) {
  const { billing, others, changesTo } = plan;
  if (!changesTo || billing.source === "remainder") return billing;
  return others.find((o) => o.source === "remainder" && o.shopDomain === billing.shopDomain && o.plan === billing.plan) ?? billing;
}

/** The renewal row: a waiting downgrade (spec D4), else the next renewal, else the end of paid time left. */
function renewalLine(plan: ShopifyAccountPlan, cycleEnd: Date | null): string | null {
  const { changesTo } = plan;
  const billing = planNow(plan);
  if (changesTo) {
    const interval = changesTo.interval && billing.interval && changesTo.interval !== billing.interval ? `, billed ${billedEvery(changesTo.interval)}` : "";
    return `Changes to ${PLANS[changesTo.plan].name} on ${formatDate(changesTo.on)}${interval}`;
  }
  if (billing.source === "remainder" && billing.endsAt) return `Paid through Shopify until ${formatDate(billing.endsAt)}`;
  return cycleEnd ? `Renews ${formatDate(cycleEnd)}` : null;
}

/**
 * The account's plan billed through Shopify (spec D3): HUI's own controls only. No Stripe
 * portal, no Stripe plan change, no /pricing link. `sites` is omitted when another plan
 * (a higher card plan) sets the account's limits.
 */
function ShopifyPlanCard({ plan, cycleEnd, sites, storeInstalled }: { plan: ShopifyAccountPlan; cycleEnd: Date | null; sites: string | null; storeInstalled: boolean }) {
  const { billing, others } = plan;
  const now = planNow(plan);
  // On a waiting downgrade the billing entry is the remainder; the store's live charge says whether it is a test charge.
  const live = billing.source === "store" ? billing : others.find((o) => o.source === "store" && o.shopDomain === billing.shopDomain);
  const renewal = renewalLine(plan, cycleEnd);
  return (
    <section aria-label="Billed through Shopify" className={CARD}>
      <h2 className={CARD_TITLE}>Your plan</h2>
      <p className="mt-2 text-sm text-fog-300">{shopifyBilledThrough(storeName(billing))}</p>
      {live?.test ? <p className="mt-1 text-sm text-amber-300">{SHOPIFY_TEST_CHARGE}</p> : null}
      <dl className="mt-5 divide-y divide-ink-700/80 border-y border-ink-700/80">
        <Row label="Plan">{PLANS[now.plan].name}</Row>
        {now.interval ? <Row label="Billed">{now.interval === "year" ? "Annual" : "Monthly"}</Row> : null}
        {sites ? <Row label="Sites">{sites}</Row> : null}
        {renewal ? <Row label="Renewal">{renewal}</Row> : null}
      </dl>
      {storeInstalled ? (
        <Link href={PLAN_PICKER} className={`mt-6 ${CTA}`}>
          Change plan
        </Link>
      ) : (
        <p className="mt-6 text-sm text-fog-200">{SHOPIFY_NO_STORE_INSTALLED}</p>
      )}
    </section>
  );
}

/** Other stores with a live HUI charge: duplicate subscriptions (spec D1). Cancelling one is Task 13's. */
function DuplicateCharges({ plan }: { plan: ShopifyAccountPlan }) {
  const dupes = plan.others.filter((o) => o.source === "store" && o.shopDomain !== plan.billing.shopDomain);
  if (dupes.length === 0) return null;
  return (
    <section aria-label="Another store with a charge" className={CARD}>
      <p className="text-sm text-fog-200">You are paying for HUI in more than one store. One plan covers your whole account.</p>
      <ul className="mt-4 divide-y divide-ink-700/80 border-y border-ink-700/80">
        {dupes.map((d) => (
          <li key={d.shopDomain} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <span className="text-sm font-medium text-fog-100">{storeName(d)}</span>
            <span className="text-sm text-fog-400">{PLANS[d.plan].name}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A card plan still live beside a Shopify plan (after a move, spec D2): what it is and when it
 * ends, without Stripe controls (the account is billed by Shopify, ruling R8). HUI sets a card
 * plan on the Shopify tier or below to end at its period end (`settleBillingOverlap`); a higher
 * one stays, and the owner is told to cancel the Shopify charge (the control is Task 13's).
 */
function CardPlanAlongside({ sub, shopify, sites }: { sub: SubscriptionRow; shopify: ShopifyAccountPlan; sites: string | null }) {
  const ending = sub.cancelAtPeriodEnd || sub.cancelAt != null;
  const ends = sub.cancelAt ?? sub.currentPeriodEnd;
  const kept = !ending && PLAN_RANK[sub.plan] > PLAN_RANK[shopify.billing.plan];
  return (
    <section aria-label="Card plan" className={CARD}>
      <h2 className={CARD_TITLE}>Card plan</h2>
      <p className="mt-1 text-sm text-fog-200">
        {kept
          ? "Your card plan is higher than your Shopify plan, so it stays. Cancel the Shopify charge to stop paying twice."
          : ends
            ? `Your card plan ends on ${formatDate(ends)}. Your plan is billed through Shopify.`
            : "Your card plan ends at the end of its period. Your plan is billed through Shopify."}
      </p>
      <dl className="mt-5 divide-y divide-ink-700/80 border-y border-ink-700/80">
        <Row label="Plan">{PLANS[sub.plan].name}</Row>
        <Row label="Billed">{sub.interval === "year" ? "Annual" : "Monthly"}</Row>
        <Row label="Status">
          <span className={sub.status === "past_due" ? "text-rose-300" : "text-emerald-300"}>{CARD_STATUS_LABEL[sub.status] ?? sub.status}</span>
        </Row>
        {sites ? <Row label="Sites">{sites}</Row> : null}
      </dl>
    </section>
  );
}

/** Shown after "Change plan" redirects back (`?plan=`). */
const PLAN_NOTICE: Record<string, string> = {
  changed: "Your plan is changing. It can take a few seconds to show here.",
  unchanged: "You're already on that plan.",
  confirming: "We're confirming your plan change. Refresh in a minute.",
  checked: "Back from Shopify. This is the plan Shopify has on record.",
};

/**
 * /dashboard/billing: what the account pays for, read from the subscription mirror.
 * Session, DB and searchParams are request-time data: this runs only under the page's <Suspense>.
 */
export async function BillingOverview({ searchParams }: { searchParams?: Promise<{ plan?: string }> } = {}) {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const [entitlement, shopifyPlan, sub, activeSites, params] = await Promise.all([
    getAccountEntitlement(db, user),
    getShopifyAccountPlan(db, user.id),
    currentAccessSubscription(db, user.id),
    activeSiteCount(db, user.id),
    searchParams ?? Promise.resolve({ plan: undefined }),
  ]);
  const notice = params.plan ? PLAN_NOTICE[params.plan] : undefined;

  // Billed through Shopify (a charge or paid time left): HUI's own controls, never Stripe's (spec D3).
  if (shopifyPlan) {
    const sites = (plan: PlanId) => (entitlement.siteLimit === null ? siteUsage(plan, activeSites) : `${activeSites} of ${entitlement.siteLimit} ${entitlement.siteLimit === 1 ? "site" : "sites"}`);
    const [cycleEnd, route] = await Promise.all([shopifyCycleEnd(shopifyPlan), planRoute(db, user.id)]);
    // Paid time left with no installed store (after an uninstall): no charge can be made anywhere.
    const storeInstalled = route.via === "shopify" && route.stores.length > 0;
    const card = sub ? <CardPlanAlongside sub={sub} shopify={shopifyPlan} sites={entitlement.source === "subscription" ? sites(sub.plan) : null} /> : null;
    const shopifyCard = (
      <ShopifyPlanCard plan={shopifyPlan} cycleEnd={cycleEnd} sites={entitlement.source === "shopify" ? sites(shopifyPlan.billing.plan) : null} storeInstalled={storeInstalled} />
    );
    return (
      <div className="space-y-6">
        <div>
          <h1 className={TITLE}>Billing</h1>
          <Notice text={notice} />
        </div>
        {entitlement.source === "subscription" ? card : shopifyCard}
        {entitlement.source === "subscription" ? shopifyCard : card}
        <DuplicateCharges plan={shopifyPlan} />
      </div>
    );
  }

  if (entitlement.source === "beta") {
    return (
      <section className={CARD}>
        <h1 className={TITLE}>Billing</h1>
        <p className="mt-2 text-sm text-fog-400">You&apos;re in the HUI beta. No billing needed.</p>
      </section>
    );
  }

  if (!sub) {
    // A Shopify-route account chooses in HUI's picker; anyone else on the pricing page (spec D10).
    const href = (await planRoute(db, user.id)).via === "shopify" ? PLAN_PICKER : "/pricing";
    return (
      <section className={CARD}>
        <h1 className={TITLE}>Billing</h1>
        <Notice text={notice} />
        <p className="mt-2 text-sm text-fog-400">You don&apos;t have a plan yet.</p>
        <Link href={href} className={`mt-4 ${CTA}`}>
          Choose a plan
        </Link>
      </section>
    );
  }

  const canChange = sub.status === "active" || sub.status === "trialing";
  // The founding discount is annual only, so only an annual owner can lose it by switching.
  const founding = canChange && sub.interval === "year" && isBillingConfigured() ? await subscriptionHasFoundingDiscount(getStripe(), sub.id) : false;
  const paymentFailed = params.plan === "payment_failed";
  // A scheduled cancellation can end before the period does.
  const endsOn = sub.cancelAt ?? sub.currentPeriodEnd;
  return (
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
    </section>
  );
}
