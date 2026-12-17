"use server";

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
import { currentAccessSubscription } from "@/lib/billing/entitlement";
import { changeSubscriptionPlan, planChangeLookupKeys } from "@/lib/billing/plan-change";
import { planRoute } from "@/lib/billing/plan-route";
import { lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan } from "@/lib/billing/shopify-account-plan";
import { createShopifyCharge, ShopifyChargeError, type ShopifyChargeErrorCode } from "@/lib/billing/shopify-charge";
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
  return query ? `/dashboard/billing/plan?${query}` : "/dashboard/billing/plan";
}

type SessionUser = NonNullable<Awaited<ReturnType<typeof getSessionUser>>>;

async function portalUrl(customer: string): Promise<string> {
  const session = await getStripe().billingPortal.sessions.create({ customer, return_url: `${billingBaseUrl()}/dashboard/billing` });
  return session.url;
}

/**
 * Pricing-page "Subscribe": re-checks the session and verified email (the form is not trusted).
 * An account on the Shopify route (spec D10) is sent to HUI's plan picker before any Stripe call;
 * any other goes to Stripe Checkout. An account that already has an access-status subscription is
 * sent to the Customer Portal instead, so it never gets a second subscription. Before Stripe is
 * set up (no secret key) it goes back to /pricing, which shows the waitlist.
 */
export async function startCheckout(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(isBillingConfigured() ? "/sign-in?next=/pricing" : "/pricing");
  if (!user.emailVerified) redirect("/pricing?billing=verify");
  if ((await planRoute(db, user.id)).via === "shopify") redirect(pickerPath(formData));
  if (!isBillingConfigured()) redirect("/pricing");

  const choice = parsePlanForm(formData);
  if (!choice) redirect("/pricing");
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
 * Shopify, spec D2). Stripe route: Checkout, or the in-place plan change for an account that
 * already subscribes. Shopify route: a charge in the account's billing store, else in the posted
 * `shop` when it is one of the account's installed, linked stores (anything else is ignored),
 * else in its only such store; with several and no valid choice, `needs_store`. A created charge
 * redirects to Shopify's approval page; a refusal comes back as `{ error, message }`.
 */
export async function choosePlan(formData: FormData): Promise<ChoosePlanResult> {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing/plan");
  if (!user.emailVerified) return { error: "verify_email", message: CHOOSE_PLAN_MESSAGES.verify_email };
  const choice = parsePlanForm(formData);
  if (!choice) return { error: "invalid_plan", message: CHOOSE_PLAN_MESSAGES.invalid_plan };

  const move = formFlag(formData, "move");
  const route = await planRoute(db, user.id, { move });
  // Asked to move the plan to Shopify, but there is no installed, linked store to bill: never a Stripe change instead.
  if (route.via === "stripe" && move) return { error: "needs_store", message: CHOOSE_PLAN_MESSAGES.no_store };
  if (route.via === "stripe") {
    if (!isBillingConfigured()) redirect("/dashboard/billing");
    return (await hasAccessSubscription(db, user.id)) ? stripeChangePlan(user, choice) : stripeCheckout(user, choice);
  }

  const posted = formData.get("shop");
  const chosen = typeof posted === "string" ? route.stores.find((s) => s.shopDomain === posted) : undefined;
  const shopDomain = route.billingShop ?? chosen?.shopDomain ?? (route.stores.length === 1 ? route.stores[0]!.shopDomain : null);
  if (!shopDomain) {
    return { error: "needs_store", message: route.stores.length === 0 ? CHOOSE_PLAN_MESSAGES.no_store : CHOOSE_PLAN_MESSAGES.needs_store };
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
  if (!sub) redirect("/pricing");
  if (sub.status === "past_due") redirect(await portalUrl(customerId));

  const priceIds = await getPriceIdsByLookupKey(planChangeLookupKeys(target));
  const result = await changeSubscriptionPlan(db, getStripe(), { accountId: user.id, customerId, subscriptionId: sub.id, target, priceIds });
  if (result === "fix_payment") redirect(await portalUrl(customerId));
  redirect(`/dashboard/billing?plan=${result}`);
}
