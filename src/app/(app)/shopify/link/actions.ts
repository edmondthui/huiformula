"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { CHOOSE_SITE_MESSAGE, NO_STORE_PASS_MESSAGE, storeFromPass } from "@/lib/connectors/shopify-link";
import { linkShopifyStore, STORE_TAKEN_MESSAGE } from "@/lib/connectors/shopify-installation";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { passCookieOptions, SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { shopifyWriteAllowed } from "@/lib/billing/entitlement";
import { shopifyPlanPageUrl } from "@/lib/billing/shopify-plan-url";
import { addSite, type AddSiteReason } from "@/lib/dashboard/add-site";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

export interface LinkShopifyState {
  error?: string;
  /** Linked, and the store has no HUI plan yet: the last step is choosing one in Shopify. */
  choosePlan?: { siteId: string; planUrl: string | null };
}

const ADD_REFUSED: Partial<Record<AddSiteReason, string>> = {
  email_unverified: "Verify your email address first, then open HUI from Apps in your Shopify admin again.",
  invalid_url: "HUI can't add this store's address as a site.",
};

/**
 * useActionState action of the link page. Session first; then the store pass, re-opened and
 * re-checked (the shop never comes from the form); `siteId` must be one of the sites the page
 * offered, or `"new"` when it offered to add the store's domain. On success the pass is cleared;
 * when HUI may write to the store (its plan is active, or the owner is on the beta list) the owner
 * goes to the site's Settings, else the page shows the last step: choosing a plan in Shopify. A
 * store already on a plan gets its site's first audit started at once. A paused site may be
 * linked: linking spends nothing, and a store's own plan is how a Shopify site is paid for.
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
    });
    if (added.kind === "denied") {
      // The account already has a site on this domain (another spelling of it): link that one.
      if (added.reason === "already_added" && added.siteId) siteId = added.siteId;
      else return { error: ADD_REFUSED[added.reason] ?? "HUI couldn't add this store as a site. Try again." };
    } else {
      siteId = added.siteId;
    }
  } else if (typeof choice === "string" && options.matchingSites.some((s) => s.id === choice)) {
    siteId = choice;
  } else {
    return { error: CHOOSE_SITE_MESSAGE };
  }

  if (siteId !== options.linkedSiteId) {
    const startAudit = { dailyTokenCap: getDailyTokenCap(), enqueue: enqueueAuditRunFromWeb };
    const linked = await linkShopifyStore(db, { accountId: user.id, siteId, shop }, { startAudit });
    if (!linked.ok) return { error: linked.error };
  }
  jar.set(SHOPIFY_PASS_COOKIE, "", passCookieOptions(0));
  if (!(await shopifyWriteAllowed(db, siteId))) return { choosePlan: { siteId, planUrl: shopifyPlanPageUrl(shop) } };
  redirect(`/sites/${siteId}/settings?shopify=connected`);
}
