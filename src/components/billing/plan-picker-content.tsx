import { inArray } from "drizzle-orm";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AppPageHeader, PANEL, TEXT_LINK } from "@/components/app/ui";
import { PlanPicker, type PickerStore, type PlanPickerProps, type StoreChange } from "@/components/billing/plan-picker";
import { getSessionUser } from "@/lib/auth/auth";
import { activeSiteCount } from "@/lib/billing/checkout";
import { currentAccessSubscription } from "@/lib/billing/entitlement";
import { subscriptionHasFoundingDiscount } from "@/lib/billing/plan-change";
import { linkStoreFirst } from "@/lib/billing/plan-destination";
import { PLAN_PICKER_PATH, PRICING_PATH } from "@/lib/billing/plan-links";
import { planRoute } from "@/lib/billing/plan-route";
import { PLANS, pickerPlans, type Interval, type PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan, shopifyTestStores, storePlanState } from "@/lib/billing/shopify-account-plan";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";
import { shopifyInstallations } from "@/lib/db/schema";

type Query = { [key: string]: string | string[] | undefined };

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

/** One store's plan as plain values for the picker. */
async function storeChange(accountId: string, shopDomain: string): Promise<StoreChange> {
  const { live, kept, locked, keptUntil, liveUntil, test } = await storePlanState(db, accountId, shopDomain);
  // An undo starts at the end of the live charge's own period, which Shopify counts from its approval.
  const next = keptUntil && liveUntil && liveUntil > keptUntil ? liveUntil : keptUntil;
  return { live, kept, locked, keptUntil: keptUntil && formatDate(keptUntil), nextCharge: next && formatDate(next), test };
}

/**
 * `/dashboard/billing/plan`: HUI's own plan picker (spec D10). Reads the session, the account's
 * route (`planRoute`; `?move=1` asks to move a card plan to Shopify), its plans and its active
 * site count, and hands the client picker plain values only. An account with no linked store but a
 * store pass in this browser links the store first. Request-time data: render under <Suspense>.
 */
export async function PlanPickerContent({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${PLAN_PICKER_PATH}`);
  const query = await searchParams;
  const move = first(query.move) === "1";

  const route = await planRoute(db, user.id, { move });
  if (route.via === "stripe") {
    if (await linkStoreFirst(db, user.id)) redirect(SHOPIFY_LINK_PATH);
    if (!isBillingConfigured()) redirect(PRICING_PATH);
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
    const change = shopDomain ? await storeChange(user.id, shopDomain) : null;
    // The owner picks among several stores: a development store on a test charge shows its own plan.
    const tests = shopDomain ? [] : (await shopifyTestStores(db, user.id)).map((s) => s.shopDomain);
    const offered = await withInstallStatus(billingStore.length > 0 ? billingStore : route.stores);
    const stores = await Promise.all(offered.map(async (s) => (tests.includes(s.shopDomain) ? { ...s, change: await storeChange(user.id, s.shopDomain) } : s)));
    // A test charge is the current plan of its own store only, never of another store picked here.
    const accountPlan = billing?.test ? null : billing;
    props = {
      route: "shopify",
      plans: pickerPlans(),
      current: accountPlan ? { plan: accountPlan.plan, interval: accountPlan.interval } : sub ? { plan: sub.plan, interval: sub.interval } : null,
      stores,
      billingShopName: billingStore[0] ? billingStore[0].shopName || billingStore[0].shopDomain : null,
      pauseWarning: overAgency > 0 ? { count: overAgency, date: cardEnd ? formatDate(cardEnd) : null } : null,
      preselect: preselection(query),
      changesTo: shopifyPlan?.changesTo ? { plan: shopifyPlan.changesTo.plan, date: formatDate(shopifyPlan.changesTo.on) } : null,
      remainderUntil: billing?.source === "remainder" && !shopifyPlan?.changesTo && billing.endsAt ? formatDate(billing.endsAt) : null,
      move: moving ? { founding } : null,
      change,
    };
  }

  return (
    <div className="space-y-6">
      <AppPageHeader
        title="Choose a plan"
        description={props.change?.test ? "A test charge covers its development store only." : route.via === "shopify" ? "Your HUI plan is billed through Shopify. One plan covers every site in your account." : "One plan covers every site in your account."}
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
