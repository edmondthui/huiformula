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
import { lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { getPriceIdsByLookupKey, getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { db } from "@/lib/db/client";

const PLAN_IDS: readonly string[] = ["starter", "pro", "agency"] satisfies PlanId[];
const INTERVALS: readonly string[] = ["month", "year"] satisfies Interval[];

/** The form's plan and interval, or null for anything else. */
function parsePlanForm(formData: FormData): { plan: PlanId; interval: Interval } | null {
  const plan = formData.get("plan");
  const interval = formData.get("interval");
  if (typeof plan !== "string" || !PLAN_IDS.includes(plan) || typeof interval !== "string" || !INTERVALS.includes(interval)) return null;
  return { plan: plan as PlanId, interval: interval as Interval };
}

async function portalUrl(customer: string): Promise<string> {
  const session = await getStripe().billingPortal.sessions.create({ customer, return_url: `${billingBaseUrl()}/dashboard/billing` });
  return session.url;
}

/**
 * Pricing-page "Subscribe": re-checks the session and verified email (the form is not trusted),
 * then sends the owner to Stripe Checkout. An account that already has an access-status
 * subscription is sent to the Customer Portal instead, so it never gets a second subscription.
 * Before Stripe is set up (no secret key) it goes back to /pricing, which shows the waitlist.
 */
export async function startCheckout(formData: FormData): Promise<void> {
  if (!isBillingConfigured()) redirect("/pricing");
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/pricing");
  if (!user.emailVerified) redirect("/pricing?billing=verify");

  const choice = parsePlanForm(formData);
  if (!choice) redirect("/pricing");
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

/** "Manage billing": opens the Stripe Customer Portal for the signed-in account's customer. */
export async function openBillingPortal(): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const customer = await findCustomerId(db, user.id);
  if (!customer) redirect("/pricing");
  redirect(await portalUrl(customer));
}

/**
 * "Change plan" on /dashboard/billing: moves the signed-in owner's own subscription (found from the
 * session, never from the form) to the chosen plan and interval in place, with one Stripe update.
 * Replaces the Portal's plan switch, which can't handle Agency's extra-site item. Only for an
 * active or trialing subscription: past_due goes to the Portal to fix the card first. Unknown
 * values change nothing. An upgrade whose payment fails changes nothing and comes back with
 * `?plan=payment_failed`. The webhook mirrors the result and applies the new site limit.
 */
export async function changePlan(formData: FormData): Promise<void> {
  if (!isBillingConfigured()) redirect("/dashboard/billing");
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const target = parsePlanForm(formData);
  if (!target) redirect("/dashboard/billing");

  const [sub, customerId] = await Promise.all([currentAccessSubscription(db, user.id), findCustomerId(db, user.id)]);
  if (!sub || !customerId) redirect("/pricing");
  if (sub.status === "past_due") redirect(await portalUrl(customerId));

  const priceIds = await getPriceIdsByLookupKey(planChangeLookupKeys(target));
  const result = await changeSubscriptionPlan(db, getStripe(), { accountId: user.id, customerId, subscriptionId: sub.id, target, priceIds });
  if (result === "fix_payment") redirect(await portalUrl(customerId));
  redirect(`/dashboard/billing?plan=${result}`);
}
