"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { CHOOSE_SITE_MESSAGE, NO_STORE_PASS_MESSAGE, storeFromPass } from "@/lib/connectors/shopify-link";
import { linkShopifyStore, STORE_TAKEN_MESSAGE } from "@/lib/connectors/shopify-installation";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { passCookieOptions, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { currentAccessSubscription, shopifyWriteBlock } from "@/lib/billing/entitlement";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";
import { addSite, type AddSiteReason } from "@/lib/dashboard/add-site";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

export interface LinkShopifyState {
  error?: string;
  /** Adding the store's site is an extra site on the account's card-billed Agency plan: nothing was added yet, the form asks (ruling R19). */
  confirmExtraSite?: true;
  /**
   * Linked, but HUI may not write to the store yet: the last step is choosing a plan in HUI's
   * picker. `no_plan`: the account has none billed through Shopify; `move_from_stripe`: its plan
   * is billed by card (Stripe) and has to move to Shopify first (spec D2); `plan` and `interval`
   * are the card plan's, preselected in the picker.
   */
  choosePlan?: { siteId: string; reason: "no_plan" } | { siteId: string; reason: "move_from_stripe"; plan: PlanId; interval: Interval };
}

const ADD_REFUSED: Partial<Record<AddSiteReason, string>> = {
  email_unverified: "Verify your email address first, then open HUI from Apps in your Shopify admin again.",
  invalid_url: "HUI can't add this store's address as a site.",
};

/**
 * useActionState action of the link page. Session first; then the store pass, re-opened and
 * re-checked (the shop never comes from the form); `siteId` must be one of the sites the page
 * offered, or `"new"` when it offered to add the store's domain (added even over the
 * limit: an install must not dead-end; a card-billed Agency account past its included sites confirms
 * the extra site's price first, `confirmExtraSite=1`). After linking the account's site limit is applied, so a
 * store over it is paused. On success the pass is cleared; when HUI may write to the store (the
 * account's plan is billed through Shopify, or the owner is on the beta list) the owner goes to
 * the site's Settings, else the page shows the last step: choosing a plan (`choosePlan`, no URL:
 * the page links to HUI's picker). An account with a plan gets its never-audited sites' first
 * audits started at once. A paused site may be linked: linking spends nothing.
 */
export async function linkShopifyStoreAction(_prev: LinkShopifyState, formData: FormData): Promise<LinkShopifyState> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(SHOPIFY_LINK_PATH)}`);
  const jar = await cookies();
  const options = await storeFromPass(db, user.id, jar.get(SHOPIFY_PASS_COOKIE)?.value);
  if (!options) return { error: NO_STORE_PASS_MESSAGE };
  if (options.takenByAnotherAccount) return { error: STORE_TAKEN_MESSAGE };
  const shop = options.store.shopDomain;

  const choice = formData.get("siteId");
  let siteId: string;
  if (options.linkedSiteId) {
    siteId = options.linkedSiteId;
  } else if (choice === "new" && options.newSiteDomain) {
    const added = await addSite({
      db,
      user,
      rawUrl: `https://${options.newSiteDomain}`,
      now: new Date(),
      dailyTokenCap: getDailyTokenCap(),
      enqueue: enqueueAuditRunFromWeb,
      viaShopify: { shop },
      confirmExtraSite: formData.get("confirmExtraSite") === "1",
      syncExtraSites: (accountId) => syncAgencyExtraSites(db, accountId, { stripe: getStripe() }),
    });
    if (added.kind === "denied") {
      // The account already has a site on this domain (another spelling of it): link that one.
      if (added.reason === "already_added" && added.siteId) siteId = added.siteId;
      // The store pass stays: confirming posts the same form again.
      else if (added.reason === "confirm_extra_site") return { confirmExtraSite: true };
      else return { error: ADD_REFUSED[added.reason] ?? "HUI couldn't add this store as a site. Try again." };
    } else {
      siteId = added.siteId;
    }
  } else if (typeof choice === "string" && options.matchingSites.some((s) => s.id === choice)) {
    siteId = choice;
  } else {
    return { error: CHOOSE_SITE_MESSAGE };
  }

  let linked: Awaited<ReturnType<typeof linkShopifyStore>> = { ok: true };
  try {
    if (siteId !== options.linkedSiteId) {
      const startAudit = { dailyTokenCap: getDailyTokenCap(), enqueue: enqueueAuditRunFromWeb };
      linked = await linkShopifyStore(db, { accountId: user.id, siteId, shop }, { startAudit });
    }
  } finally {
    // Every site counts, whether or not the link worked: the site may have just been added, and a
    // site over the account's limit is paused (linkShopifyStore already did this for a new link).
    try {
      await enforceSiteLimit(db, user.id);
    } catch (err) {
      console.error(`shopify link site limit failed: ${err instanceof Error ? err.name : "unknown error"} ${shop}`);
    }
  }
  if (!linked.ok) return { error: linked.error };
  jar.set(SHOPIFY_PASS_COOKIE, "", passCookieOptions(0));
  if ((await shopifyWriteBlock(db, siteId)) !== null) {
    const card = await currentAccessSubscription(db, user.id);
    return { choosePlan: card ? { siteId, reason: "move_from_stripe", plan: card.plan, interval: card.interval } : { siteId, reason: "no_plan" } };
  }
  redirect(`/sites/${siteId}/settings?shopify=connected`);
}
