import { inArray } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AppPageHeader, PANEL, TEXT_LINK } from "@/components/app/ui";
import { PlanPicker, type PickerStore, type PlanPickerProps } from "@/components/billing/plan-picker";
import { getSessionUser } from "@/lib/auth/auth";
import { activeSiteCount } from "@/lib/billing/checkout";
import { currentAccessSubscription } from "@/lib/billing/entitlement";
import { subscriptionHasFoundingDiscount } from "@/lib/billing/plan-change";
import { planDestination } from "@/lib/billing/plan-destination";
import { planRoute } from "@/lib/billing/plan-route";
import { PLANS, pickerPlans, type Interval, type PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan, storePlanState } from "@/lib/billing/shopify-account-plan";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { storeFromPass } from "@/lib/connectors/shopify-link";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";
import { shopifyInstallations } from "@/lib/db/schema";

type Query = { [key: string]: string | string[] | undefined };

const PICKER_PATH = "/dashboard/billing/plan";
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const formatDate = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** `?plan=` and `?interval=` only when both are values HUI knows. */
function preselection(query: Query): { plan: PlanId; interval: Interval } | null {
  const plan = first(query.plan);
  const interval = first(query.interval);
  if (!plan || !Object.hasOwn(PLANS, plan) || (interval !== "month" && interval !== "year")) return null;
  return { plan: plan as PlanId, interval };
}

/** Installation status per store, to mark a store whose token is broken (charging it is refused until HUI is installed again). */
async function withInstallStatus(stores: { shopDomain: string; shopName: string | null }[]): Promise<PickerStore[]> {
  if (stores.length === 0) return [];
  const rows = await db
    .select({ shopDomain: shopifyInstallations.shopDomain, status: shopifyInstallations.status })
    .from(shopifyInstallations)
    .where(inArray(shopifyInstallations.shopDomain, stores.map((s) => s.shopDomain)));
  const status = new Map(rows.map((r) => [r.shopDomain, r.status]));
  return stores.map((s) => ({ shopDomain: s.shopDomain, shopName: s.shopName, needsReinstall: status.get(s.shopDomain) !== "active" }));
}

/**
 * `/dashboard/billing/plan`: HUI's own plan picker (spec D10). Reads the session, the account's
 * route (`planRoute`; `?move=1` asks to move a card plan to Shopify), its plans and its active
 * site count, and hands the client picker plain values only. An account with no linked store but a
 * store pass in this browser links the store first. Request-time data: render under <Suspense>.
 */
export async function PlanPickerContent({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${PICKER_PATH}`);
  const query = await searchParams;
  const move = first(query.move) === "1";

  const route = await planRoute(db, user.id, { move });
  if (route.via === "stripe") {
    const pass = await storeFromPass(db, user.id, (await cookies()).get(SHOPIFY_PASS_COOKIE)?.value);
    if (pass && !pass.linkedSiteId) redirect(SHOPIFY_LINK_PATH);
    if (!isBillingConfigured()) redirect((await planDestination(db, user.id)).href);
  }

  const [shopifyPlan, sub, activeSites] = await Promise.all([
    getShopifyAccountPlan(db, user.id),
    currentAccessSubscription(db, user.id),
    activeSiteCount(db, user.id),
  ]);

  let props: PlanPickerProps;
  if (route.via === "stripe") {
    props = {
      route: "stripe",
      plans: pickerPlans(),
      current: sub ? { plan: sub.plan, interval: sub.interval } : null,
      stores: [],
      billingShopName: null,
      pauseWarning: null,
      preselect: preselection(query),
      changesTo: null,
      remainderUntil: null,
      move: null,
      change: null,
    };
  } else {
    const billing = shopifyPlan?.billing ?? null;
    // Billed through a store: only that store can take the change (spec D1).
    const billingStore = route.billingShop ? route.stores.filter((s) => s.shopDomain === route.billingShop) : [];
    const moving = shopifyPlan === null && sub !== null;
    const founding = moving && sub.interval === "year" && isBillingConfigured() ? await subscriptionHasFoundingDiscount(getStripe(), sub.id) : false;
    const overAgency = activeSites - PLANS.agency.includedSites;
    const cardEnd = sub ? (sub.cancelAt ?? sub.currentPeriodEnd) : null;
    // The store the choice is made in, when it is known: what it pays for now decides what a choice does.
    const shopDomain = route.billingShop ?? (route.stores.length === 1 ? route.stores[0]!.shopDomain : null);
    const state = shopDomain ? await storePlanState(db, user.id, shopDomain) : null;
    props = {
      route: "shopify",
      plans: pickerPlans(),
      current: billing ? { plan: billing.plan, interval: billing.interval } : sub ? { plan: sub.plan, interval: sub.interval } : null,
      stores: await withInstallStatus(billingStore.length > 0 ? billingStore : route.stores),
      billingShopName: billingStore[0] ? billingStore[0].shopName || billingStore[0].shopDomain : null,
      pauseWarning: overAgency > 0 ? { count: overAgency, date: cardEnd ? formatDate(cardEnd) : null } : null,
      preselect: preselection(query),
      changesTo: shopifyPlan?.changesTo ? { plan: shopifyPlan.changesTo.plan, date: formatDate(shopifyPlan.changesTo.on) } : null,
      remainderUntil: billing?.source === "remainder" && !shopifyPlan?.changesTo && billing.endsAt ? formatDate(billing.endsAt) : null,
      move: moving ? { founding } : null,
      change: state && { live: state.live, kept: state.kept, keptCoversCycle: state.keptCoversCycle, nextCharge: state.keptUntil && formatDate(state.keptUntil), test: state.test },
    };
  }

  return (
    <div className="space-y-6">
      <AppPageHeader
        title="Choose a plan"
        description={route.via === "shopify" ? "Your HUI plan is billed through Shopify. One plan covers every site in your account." : "One plan covers every site in your account."}
        actions={
          <Link href="/dashboard/billing" className={`text-sm ${TEXT_LINK}`}>
            Back to billing
          </Link>
        }
      />
      <section className={`${PANEL} px-5 py-6 sm:px-6`}>
        <PlanPicker {...props} />
      </section>
    </div>
  );
}
