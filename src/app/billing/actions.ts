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
import { lookupKey, type Interval, type PlanId } from "@/lib/billing/plans";
import { getPriceIdsByLookupKey, getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { db } from "@/lib/db/client";

const PLAN_IDS: readonly string[] = ["starter", "pro", "agency"] satisfies PlanId[];
const INTERVALS: readonly string[] = ["month", "year"] satisfies Interval[];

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

  const plan = formData.get("plan");
  const interval = formData.get("interval");
  if (typeof plan !== "string" || !PLAN_IDS.includes(plan) || typeof interval !== "string" || !INTERVALS.includes(interval)) {
    redirect("/pricing");
  }
  const planId = plan as PlanId;
  const intervalId = interval as Interval;

  const stripe = getStripe();
  if (await hasAccessSubscription(db, user.id)) {
    const customer = await getOrCreateCustomer(db, stripe, user);
    redirect(await portalUrl(customer));
  }

  const customerId = await getOrCreateCustomer(db, stripe, user);
  const keys = [lookupKey(planId, intervalId), ...(planId === "agency" ? [lookupKey("agency_extra_site", intervalId)] : [])];
  const [activeSites, priceIds, foundingValid] = await Promise.all([
    activeSiteCount(db, user.id),
    getPriceIdsByLookupKey(keys),
    planId === "agency" && intervalId === "year" ? foundingCouponValid(stripe) : Promise.resolve(false),
  ]);
  const create = (withFounding: boolean) =>
    createExclusiveCheckoutSession(db, stripe, user.id, {
      ...buildCheckoutParams({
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
      customer: customerId,
    });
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
