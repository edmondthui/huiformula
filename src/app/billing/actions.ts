"use server";

import { and, eq, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import {
  activeSiteCount,
  billingBaseUrl,
  buildCheckoutParams,
  createExclusiveCheckoutSession,
  checkoutIdentifier,
  findCustomerId,
  foundingCouponValid,
  getOrCreateCustomer,
  hasAccessSubscription,
  isCouponRejected,
} from "@/lib/billing/checkout";
import { currentAccessSubscription, getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { changeSubscriptionPlan, planChangeLookupKeys } from "@/lib/billing/plan-change";
import { linkStoreFirst } from "@/lib/billing/plan-destination";
import { PLAN_PICKER_PATH, PRICING_PATH } from "@/lib/billing/plan-links";
import { planRoute } from "@/lib/billing/plan-route";
import { lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { accountBillingStore, duplicateStores, getShopifyAccountPlan, shopifyTestStores } from "@/lib/billing/shopify-account-plan";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import {
  cancelAndConfirm,
  clearCancelRequested,
  createShopifyCharge,
  markCancelRequested,
  shopifyChargeState,
  ShopifyChargeError,
  type ShopifyChargeErrorCode,
} from "@/lib/billing/shopify-charge";
import { cycleEndAhead, grantRemainder, remainderFromStored } from "@/lib/billing/shopify-remainder";
import { enforceSiteLimit } from "@/lib/billing/site-limit";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { getPriceIdsByLookupKey, getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { db } from "@/lib/db/client";

const PLAN_IDS: readonly string[] = ["starter", "pro", "agency"] satisfies PlanId[];
const INTERVALS: readonly string[] = ["month", "year"] satisfies Interval[];

const formPlan = (formData: FormData): PlanId | null => {
  const plan = formData.get("plan");
  return typeof plan === "string" && PLAN_IDS.includes(plan) ? (plan as PlanId) : null;
};
const formInterval = (formData: FormData): Interval | null => {
  const interval = formData.get("interval");
  return typeof interval === "string" && INTERVALS.includes(interval) ? (interval as Interval) : null;
};

/** The form's plan and interval, or null for anything else. */
function parsePlanForm(formData: FormData): { plan: PlanId; interval: Interval } | null {
  const plan = formPlan(formData);
  const interval = formInterval(formData);
  return plan && interval ? { plan, interval } : null;
}

/** A checkbox or hidden field that is on. */
const formFlag = (formData: FormData, name: string): boolean => {
  const v = formData.get(name);
  return v === "on" || v === "true";
};

/** HUI's plan picker, carrying only a plan and an interval HUI knows. */
function pickerPath(formData: FormData): string {
  const params = new URLSearchParams();
  const plan = formPlan(formData);
  const interval = formInterval(formData);
  if (plan) params.set("plan", plan);
  if (interval) params.set("interval", interval);
  const query = params.toString();
  return query ? `${PLAN_PICKER_PATH}?${query}` : PLAN_PICKER_PATH;
}

type SessionUser = NonNullable<Awaited<ReturnType<typeof getSessionUser>>>;

async function portalUrl(customer: string): Promise<string> {
  const session = await getStripe().billingPortal.sessions.create({ customer, return_url: `${billingBaseUrl()}/dashboard/billing` });
  return session.url;
}

/**
 * Pricing-page "Subscribe": re-checks the session and verified email (the form is not trusted).
 * An account on the Shopify route (spec D10) is sent to HUI's plan picker before any Stripe call, and
 * one that came from Shopify without linking its store yet to link it (`linkStoreFirst`); any other goes to Stripe Checkout. An account that already has an access-status subscription is
 * sent to the Customer Portal instead, so it never gets a second subscription. Before Stripe is
 * set up (no secret key) it goes back to /pricing, which shows the waitlist.
 */
export async function startCheckout(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(isBillingConfigured() ? `/sign-in?next=${PRICING_PATH}` : PRICING_PATH);
  if (!user.emailVerified) redirect(`${PRICING_PATH}?billing=verify`);
  if ((await planRoute(db, user.id)).via === "shopify") redirect(pickerPath(formData));
  if (await linkStoreFirst(db, user.id)) redirect(SHOPIFY_LINK_PATH);
  if (!isBillingConfigured()) redirect(PRICING_PATH);

  const choice = parsePlanForm(formData);
  if (!choice) redirect(PRICING_PATH);
  await stripeCheckout(user, choice);
}

/** Stripe Checkout for a signed-in, verified owner on the Stripe route (or the Portal when already subscribed). */
async function stripeCheckout(user: SessionUser, choice: { plan: PlanId; interval: Interval }): Promise<never> {
  const { plan: planId, interval: intervalId } = choice;
  const stripe = getStripe();
  const customerId = await getOrCreateCustomer(db, stripe, user);
  if (await hasAccessSubscription(db, user.id)) redirect(await portalUrl(customerId));

  const keys = [lookupKey(planId, intervalId), ...(planId === "agency" ? [lookupKey("agency_extra_site", intervalId)] : [])];
  const [activeSites, priceIds, foundingValid] = await Promise.all([
    activeSiteCount(db, user.id),
    getPriceIdsByLookupKey(keys),
    planId === "agency" && intervalId === "year" ? foundingCouponValid(stripe) : Promise.resolve(false),
  ]);
  const create = (withFounding: boolean) =>
    createExclusiveCheckoutSession(
      db,
      stripe,
      user.id,
      buildCheckoutParams({
        customerId,
        accountId: user.id,
        plan: planId,
        interval: intervalId,
        activeSites,
        priceIds,
        foundingValid: withFounding,
        baseUrl: billingBaseUrl(),
        identifier: checkoutIdentifier(),
      }),
    );
  let result;
  try {
    result = await create(foundingValid);
  } catch (err) {
    // The founding coupon ran out between the validity check and the create: once more without it
    // (promotion codes offered instead), rather than an error page.
    if (!foundingValid || !isCouponRejected(err)) throw err;
    result = await create(false);
  }
  // Paid in another tab, or Stripe already has a live subscription the mirror hasn't caught up with:
  // the success page waits for the webhook instead of opening a second, payable Checkout.
  if (result.kind === "already_subscribed") redirect("/billing/success");
  if (!result.session.url) throw new Error("Stripe returned a Checkout session without a URL");
  redirect(result.session.url);
}

export type ChoosePlanErrorCode = ShopifyChargeErrorCode | "needs_store" | "invalid_plan" | "verify_email";

/** What `choosePlan` returns when it doesn't redirect. Messages are fixed copy. */
export type ChoosePlanResult = { error: ChoosePlanErrorCode; message: string } | { kept: PlanId; message: string };

/** Fixed copy for the codes `choosePlan` adds to `ShopifyChargeError`'s. */
const CHOOSE_PLAN_MESSAGES = {
  needs_store: "Choose the Shopify store that bills your plan.",
  no_store: "Connect your Shopify store to one of your sites to choose a plan.",
  invalid_plan: "Choose a plan and how often to pay.",
  verify_email: "Verify your email address to choose a plan.",
} as const;

/**
 * HUI's plan picker (spec D10): one action for both routes. Re-checks the session and verified
 * email, then routes by `planRoute` (with `move` posted, a Stripe subscriber's plan moves to
 * Shopify, spec D2). Stripe route: the store this browser came from is linked first
 * (`linkStoreFirst`), else Checkout, or the in-place plan change for an account that
 * already subscribes. Shopify route: a charge in the account's billing store, else in the posted
 * `shop` when it is one of the account's installed, linked stores (anything else is ignored),
 * else in its only such store; with several and no valid choice, `needs_store`. A stored answer that
 * may be out of date is read again first; if Shopify doesn't answer, no charge is made. A created charge
 * redirects to Shopify's approval page; a refusal comes back as `{ error, message }`.
 */
export async function choosePlan(formData: FormData): Promise<ChoosePlanResult> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${PLAN_PICKER_PATH}`);
  if (!user.emailVerified) return { error: "verify_email", message: CHOOSE_PLAN_MESSAGES.verify_email };
  const choice = parsePlanForm(formData);
  if (!choice) return { error: "invalid_plan", message: CHOOSE_PLAN_MESSAGES.invalid_plan };

  const move = formFlag(formData, "move");
  const route = await planRoute(db, user.id, { move });
  // Asked to move the plan to Shopify, but there is no installed, linked store to bill: never a Stripe change instead.
  if (route.via === "stripe" && move) return { error: "needs_store", message: CHOOSE_PLAN_MESSAGES.no_store };
  if (route.via === "stripe") {
    if (await linkStoreFirst(db, user.id)) redirect(SHOPIFY_LINK_PATH);
    if (!isBillingConfigured()) redirect("/dashboard/billing");
    return (await hasAccessSubscription(db, user.id)) ? stripeChangePlan(user, choice) : stripeCheckout(user, choice);
  }

  const posted = formData.get("shop");
  const chosen = typeof posted === "string" ? route.stores.find((s) => s.shopDomain === posted) : undefined;
  const shopDomain = route.billingShop ?? chosen?.shopDomain ?? (route.stores.length === 1 ? route.stores[0]!.shopDomain : null);
  if (!shopDomain) {
    return { error: "needs_store", message: route.stores.length === 0 ? CHOOSE_PLAN_MESSAGES.no_store : CHOOSE_PLAN_MESSAGES.needs_store };
  }

  // What HUI stored may be out of date: a change waiting for approval may already be approved, and a
  // passed cycle end means Shopify has renewed the charge since. Read the store first (as Cancel plan does).
  const now = new Date();
  const before = await installationOf(shopDomain);
  if (before?.status === "active" && (changeWaits(before) || (before.billingStatus === "active" && !cycleEndAhead(before.billingPeriodEnd, now)))) {
    if ((await refreshShopifyBilling(db, shopDomain, { now, maxAgeMs: 0, planChanged: true })) === "unknown") {
      const { code, message } = new ShopifyChargeError("unavailable");
      return { error: code, message };
    }
  }

  let result;
  try {
    result = await createShopifyCharge(db, {
      accountId: user.id,
      shopDomain,
      plan: choice.plan,
      interval: choice.interval,
      confirmPause: formFlag(formData, "confirmPause"),
      origin: billingBaseUrl(),
    });
  } catch (err) {
    // The error's message is always fixed copy (never a reply, a URL or a token).
    if (err instanceof ShopifyChargeError) return { error: err.code, message: err.message };
    throw err;
  }
  if ("confirmationUrl" in result) redirect(result.confirmationUrl);
  return { kept: result.kept, message: result.message };
}

/**
 * "Manage billing": opens the Stripe Customer Portal for the signed-in account's customer. An
 * account billed by Shopify, or with no Stripe customer, goes to /dashboard/billing instead.
 */
export async function openBillingPortal(): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  // Billed by Shopify (a Stripe plan may still run out after a move, spec D2): no Stripe portal (R8).
  if (await getShopifyAccountPlan(db, user.id)) redirect("/dashboard/billing");
  const customer = await findCustomerId(db, user.id);
  if (!customer) redirect("/dashboard/billing");
  redirect(await portalUrl(customer));
}

/**
 * "Change plan" on /dashboard/billing: moves the signed-in owner's own subscription (found from the
 * session, never from the form) to the chosen plan and interval in place, with one Stripe update.
 * Replaces the Portal's plan switch, which can't handle Agency's extra-site item. Only for an
 * active or trialing subscription: past_due goes to the Portal to fix the card first. Unknown
 * values change nothing. An account billed by Shopify never reaches Stripe here: /dashboard/billing.
 * An upgrade whose payment fails changes nothing and comes back with
 * `?plan=payment_failed`. The webhook mirrors the result and applies the new site limit.
 */
export async function changePlan(formData: FormData): Promise<void> {
  if (!isBillingConfigured()) redirect("/dashboard/billing");
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  // Billed by Shopify (a Stripe plan may still run out after a move, spec D2): no Stripe plan change (R8).
  if (await getShopifyAccountPlan(db, user.id)) redirect("/dashboard/billing");
  const target = parsePlanForm(formData);
  if (!target) redirect("/dashboard/billing");
  await stripeChangePlan(user, target);
}

/** The in-place Stripe plan change for a signed-in owner (see `changePlan`). No Stripe customer: the billing page. */
async function stripeChangePlan(user: SessionUser, target: { plan: PlanId; interval: Interval }): Promise<never> {
  const [sub, customerId] = await Promise.all([currentAccessSubscription(db, user.id), findCustomerId(db, user.id)]);
  if (!customerId) redirect("/dashboard/billing");
  if (!sub) redirect(PRICING_PATH);
  if (sub.status === "past_due") redirect(await portalUrl(customerId));

  const priceIds = await getPriceIdsByLookupKey(planChangeLookupKeys(target));
  const result = await changeSubscriptionPlan(db, getStripe(), { accountId: user.id, customerId, subscriptionId: sub.id, target, priceIds });
  if (result === "fix_payment") redirect(await portalUrl(customerId));
  redirect(`/dashboard/billing?plan=${result}`);
}

/** Where the billing page says a cancel isn't confirmed (fixed copy; nothing of Shopify's reply is shown). */
const CANCEL_FAILED = "/dashboard/billing?plan=cancel_failed";
const DUPLICATE_CANCEL_FAILED = "/dashboard/billing?plan=duplicate_cancel_failed";
/** HUI can't use the store's token: the owner has to open or reinstall HUI in Shopify first. */
const CANCEL_RECONNECT = "/dashboard/billing?plan=cancel_reconnect";
/** The plan was cancelled with no paid time left to keep. */
const CANCELLED_NOW = "/dashboard/billing?plan=cancelled_now";
/** A development store's test charge was cancelled and the account still has its own plan. */
const TEST_CANCELLED = "/dashboard/billing?plan=test_cancelled";

const installationOf = async (shopDomain: string) =>
  (await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain)))[0];

/** A change HUI created that isn't known to be approved yet. */
const changeWaits = (row: typeof shopifyInstallations.$inferSelect) =>
  row.billingPendingSubscriptionId !== null && row.billingPendingSubscriptionId !== row.billingSubscriptionId;

/** The page for a cancel that isn't confirmed: the reconnect message when the store's token no longer works, else `otherwise`. */
async function cancelNotConfirmed(shopDomain: string, otherwise: string): Promise<never> {
  redirect((await installationOf(shopDomain))?.status === "error" ? CANCEL_RECONNECT : otherwise);
}

/**
 * "Cancel plan" on /dashboard/billing (spec D4, rulings R10, R11, R13 and R14): the posted `shop`
 * must be the signed-in account's billing store (its best live store with an active charge, found
 * from the session), or one of its development stores on a test charge.
 *
 * 1. Reads the stored row. When it can't be trusted for this (a change waits for approval and may
 *    already be approved, or the cycle end is missing or past), asks Shopify about the stored charge
 *    by its id. Already over (an earlier cancel whose reply was lost): the row as stored is used.
 *    Still active, or replaced by another charge: the charge is read and stored again
 *    (`refreshShopifyBilling`) and that row is used. Frozen, or a failed read: stops here.
 * 2. Outside any transaction, by the ids of that row only: cancels a change still waiting for
 *    approval; then records the active charge's id (`markCancelRequested`) and cancels it without
 *    proration (during a waiting downgrade that is the lower charge, so it never bills). A charge
 *    counts as cancelled only when Shopify accepts the cancel or says that very charge is over
 *    (`cancelAndConfirm`); else nothing is granted and the page says so in fixed copy. The recorded
 *    id is cleared when Shopify refused and the charge is still active, and stays when the outcome
 *    is unknown: the next read of the store then settles it.
 * 3. In one transaction under the account's charge lock and the store's row: the account keeps the
 *    row's tier to its cycle end as a remainder (`grantRemainder` keeps a better one), and the
 *    store's charge is stored as none. A different charge stored meanwhile is left as it is.
 * 4. Always re-applies the site limit: with no paid time left the account falls to its other plan,
 *    and a read that landed meanwhile may have paused sites the remainder covers.
 */
export async function cancelShopifyPlan(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const posted = formData.get("shop");
  const now = new Date();
  const [real, tests] = await Promise.all([accountBillingStore(db, user.id, { test: false }, now), shopifyTestStores(db, user.id, now)]);
  const billing = [...(real ? [real] : []), ...tests].find((s) => s.shopDomain === posted);
  if (!billing) redirect("/dashboard/billing");
  const shopDomain = billing.shopDomain;
  const failed = () => cancelNotConfirmed(shopDomain, CANCEL_FAILED);
  const before = await installationOf(shopDomain);
  if (!before || before.billingStatus !== "active") redirect("/dashboard/billing");
  if (before.status !== "active") return failed();

  let stored = before;
  let alreadyOver = false;
  if (changeWaits(before) || !before.billingSubscriptionId || !cycleEndAhead(before.billingPeriodEnd, now)) {
    const state = before.billingSubscriptionId ? await shopifyChargeState(db, shopDomain, before.billingSubscriptionId) : "replaced";
    if (state === "unknown") return failed();
    alreadyOver = state === "over";
    if (!alreadyOver) {
      if ((await refreshShopifyBilling(db, shopDomain, { now, maxAgeMs: 0, planChanged: true })) === "unknown") return failed();
      const fresh = await installationOf(shopDomain);
      if (!fresh) redirect("/dashboard/billing");
      stored = fresh;
    }
  }
  const chargeId = stored.billingSubscriptionId;
  if (stored.billingStatus !== "active" || !chargeId) return failed();

  const pending = stored.billingPendingSubscriptionId;
  const pendingOver =
    !pending || pending === chargeId || (await cancelAndConfirm(db, shopDomain, pending, { prorate: false, pending: true })) === "over";
  // With the charge already over, the paid time is written below even if the waiting change couldn't be cancelled.
  if (!alreadyOver) {
    if (!pendingOver) return failed();
    if (!(await markCancelRequested(db, shopDomain, chargeId))) return failed();
    const cancelled = await cancelAndConfirm(db, shopDomain, chargeId, { prorate: false });
    if (cancelled === "refused") await clearCancelRequested(db, shopDomain, chargeId);
    if (cancelled !== "over") return failed();
  }

  const replaced = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${user.id}`}))`);
    const t = tx as unknown as Db;
    const [row] = await t.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain)).for("update");
    if (!row) return false;
    // The charge cancelled is still the stored one, or a read since stored none: anything else (a
    // new charge approved meanwhile) is left as it is.
    if (row.billingSubscriptionId !== null && row.billingSubscriptionId !== chargeId) return true;
    const [linked] = await t
      .select({ accountId: sites.accountId })
      .from(connections)
      .innerJoin(sites, eq(sites.id, connections.siteId))
      .where(and(eq(connections.shopDomain, shopDomain), liveShopifyLink()))
      .limit(1);
    // Paid time left, from the values HUI stored before the cancel (a read since may have cleared them).
    const kept = remainderFromStored(stored, now);
    if (kept && linked?.accountId === user.id) await grantRemainder(t, { accountId: user.id, shopDomain, shopName: stored.shopName, ...kept }, now);
    await t
      .update(shopifyInstallations)
      .set({
        billingStatus: "none",
        billingPlan: null,
        billingInterval: null,
        billingPeriodEnd: null,
        billingSubscriptionId: null,
        billingTest: false,
        billingCancelRequestedId: null,
        // Only the pending change cancelled above: one created meanwhile is kept.
        ...(pendingOver && row.billingPendingSubscriptionId === pending ? { billingPendingSubscriptionId: null, billingPendingCreatedAt: null } : {}),
        // A read that started before the cancel must not store the old charge again (it would also clear the remainder).
        billingCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(shopifyInstallations.shopDomain, shopDomain));
    return false;
  });
  await enforceSiteLimit(db, user.id);
  if (replaced || !pendingOver) redirect(CANCEL_FAILED);
  // A test charge beside the account's own plan: that plan is untouched, so never "has ended".
  if (stored.billingTest && hasPaidAccess(await getAccountEntitlement(db, user))) redirect(TEST_CANCELLED);
  redirect((await getShopifyAccountPlan(db, user.id)) ? "/dashboard/billing" : CANCELLED_NOW);
}

/**
 * "Cancel this store's charge" on /dashboard/billing (spec D1): the posted `shop` must be one of the
 * signed-in account's other stores with a live charge (a duplicate of the billing store). Cancels
 * that charge, by the id stored now, with a prorated credit, then reads the store's charge again.
 * No remainder, and no record of a requested cancel (that is Cancel plan's). A cancel that isn't confirmed writes nothing and the page shows fixed copy.
 */
export async function cancelDuplicateCharge(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const posted = formData.get("shop");
  const plan = await getShopifyAccountPlan(db, user.id);
  const duplicate =
    plan && typeof posted === "string" ? duplicateStores(plan).find((s) => s.shopDomain === posted) : undefined;
  if (!duplicate) redirect("/dashboard/billing");
  const { shopDomain } = duplicate;
  const stored = await installationOf(shopDomain);
  if (stored?.status !== "active" || !stored.billingSubscriptionId) return cancelNotConfirmed(shopDomain, DUPLICATE_CANCEL_FAILED);
  // A prorated cancel keeps no paid time: an earlier Cancel plan of this charge must not grant any.
  await clearCancelRequested(db, shopDomain, stored.billingSubscriptionId);
  if ((await cancelAndConfirm(db, shopDomain, stored.billingSubscriptionId, { prorate: true })) !== "over") return cancelNotConfirmed(shopDomain, DUPLICATE_CANCEL_FAILED);
  // HUI just cancelled it: read the store's charge now (a failed read keeps the stored answer; the daily sweep catches up).
  await refreshShopifyBilling(db, shopDomain, { maxAgeMs: 0, planChanged: true });
  redirect("/dashboard/billing");
}
