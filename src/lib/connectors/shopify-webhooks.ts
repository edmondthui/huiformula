/**
 * Shopify's webhook deliveries, after the route has checked the signature: the app was removed,
 * the store's plan changed, and the three mandatory privacy topics.
 *
 * Rules kept here:
 * - the payload is never read, stored or logged: each topic acts on the shop domain alone, and a
 *   plan change is only a signal to read the store's charge from the Admin API again (a payload
 *   never grants anything, and its status is never read);
 * - each delivery id is handled once: a repeat is acknowledged as `"duplicate"`. A delivery
 *   whose handling failed releases its id, so Shopify's retry is handled rather than swallowed;
 * - an uninstall is dated by Shopify's trigger time, so a late delivery never undoes a reinstall;
 * - `shop/redact` deletes only HUI's own rows about the store, never anything in the store, and
 *   only once the app is gone from it (for a store in `error`, Shopify rejecting its token or its
 *   refresh token counts as gone).
 *
 * Logs carry an error's name, the topic and the shop only.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { afterShopifyLinkChange, refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { redactRemainders } from "@/lib/billing/shopify-remainder";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { errName } from "@/lib/err-name";
import { changeItems, connections, shopifyInstallations, shopifyWebhookEvents, siteSettings } from "@/lib/db/schema";
import { markUninstalled, probeBrokenInstallation } from "./shopify-installation";
import { normalizeShop } from "./shopify-oauth";

export const SHOPIFY_TOPICS = ["app/uninstalled", "app_subscriptions/update", "customers/data_request", "customers/redact", "shop/redact"] as const;
export type ShopifyTopic = (typeof SHOPIFY_TOPICS)[number];

/** One delivery, from the signed request's headers. */
export interface ShopifyDelivery {
  /** `X-Shopify-Webhook-Id`. */
  id: string;
  topic: string;
  shop: string;
  /** `X-Shopify-Triggered-At`; null when missing or unreadable. */
  triggeredAt: Date | null;
}

type Outcome = "handled" | "duplicate" | "ignored";

const isTopic = (t: string): t is ShopifyTopic => (SHOPIFY_TOPICS as readonly string[]).includes(t);

/**
 * Handles one verified delivery. Unknown topics and shops that aren't myshopify domains are
 * `"ignored"` without a trace. Throws when a step fails (the route answers 500 and Shopify
 * retries); the delivery id is released first so the retry is handled.
 */
export async function handleShopifyWebhook(db: Db, d: ShopifyDelivery, opts: { fetch?: FetchLike; now?: Date } = {}): Promise<Outcome> {
  const shop = normalizeShop(d.shop);
  if (!shop || !isTopic(d.topic)) return "ignored";
  const now = opts.now ?? new Date();

  const claimed = await db
    .insert(shopifyWebhookEvents)
    .values({ id: d.id, topic: d.topic, shopDomain: shop, receivedAt: now })
    .onConflictDoNothing()
    .returning({ id: shopifyWebhookEvents.id });
  if (claimed.length === 0) return "duplicate";

  try {
    return await handleTopic(db, { ...d, topic: d.topic, shop }, now, opts.fetch);
  } catch (err) {
    // Not in one transaction with the handler (an uninstall re-applies the site limit after its
    // own commit), so the id is released by hand: Shopify's retry must not read as a duplicate.
    try {
      await db.delete(shopifyWebhookEvents).where(eq(shopifyWebhookEvents.id, d.id));
    } catch (releaseErr) {
      console.error(`shopify webhook: could not release a failed delivery: ${errName(releaseErr)} ${d.topic} ${shop}`);
    }
    throw err;
  }
}

async function handleTopic(db: Db, d: ShopifyDelivery & { topic: ShopifyTopic }, now: Date, fetch: FetchLike | undefined): Promise<Outcome> {
  switch (d.topic) {
    case "app/uninstalled": {
      const [install] = await db
        .select({ status: shopifyInstallations.status, installedAt: shopifyInstallations.installedAt })
        .from(shopifyInstallations)
        .where(eq(shopifyInstallations.shopDomain, d.shop));
      if (!install) return "ignored";
      // Removed before the current install: a late delivery from an earlier one.
      if (d.triggeredAt !== null && d.triggeredAt < install.installedAt) return "ignored";
      // Dated by Shopify's clock, so `markUninstalled` leaves alone a reinstall stored meanwhile.
      // Called for a store already uninstalled too: it finishes an uninstall that failed after
      // wiping the tokens (the site still connected). "ignored" when nothing was left to do.
      // The account keeps the store's paid plan to the cycle end HUI stored (never a date from the body).
      return (await markUninstalled(db, d.shop, d.triggeredAt ?? now, { now })) ? "handled" : "ignored";
    }
    case "app_subscriptions/update":
      // Reads the charge from the Admin API; a failed read keeps the stored answer (the daily sweep catches up).
      await refreshShopifyBilling(db, d.shop, { fetch, now, maxAgeMs: 0, planChanged: true });
      return "handled";
    case "customers/data_request":
    case "customers/redact":
      // HUI keeps no customer data: nothing to send, nothing to delete.
      return "handled";
    case "shop/redact":
      // Sent 48 hours after the app was removed. A store still in `error` may have lost its
      // uninstall webhook: one probe (its access token if in date, else its refresh token), and
      // a rejection finishes the uninstall of that same installation first (a reinstall that
      // landed meanwhile is left alone). A store that answers (reinstalled) is left alone.
      {
        const probe = await probeBrokenInstallation(db, d.shop, fetch, now);
        if (probe.result === "rejected") await markUninstalled(db, d.shop, now, { onlyIf: { status: "error", installedAt: probe.installedAt }, now });
      }
      return (await redactShop(db, d.shop, d.id)) ? "handled" : "ignored";
  }
}

/**
 * Deletes HUI's own rows about an uninstalled store, in one transaction: the Shopify items of
 * every site linked to it, those connection rows, the stored storefront password, the store's
 * other delivery ids, then the installation; plan remainders for the store keep their tier and end
 * date with the store's domain and name blanked (`redactRemainders`). The sites, their manual items and their articles
 * stay; nothing in the store is touched. A store installed again (any status but uninstalled)
 * is left alone. False when nothing was deleted for that reason.
 */
async function redactShop(db: Db, shop: string, deliveryId: string): Promise<boolean> {
  const siteIds = await db.transaction(async (tx) => {
    const [install] = await tx
      .select({ status: shopifyInstallations.status })
      .from(shopifyInstallations)
      .where(eq(shopifyInstallations.shopDomain, shop))
      .for("update");
    if (install && install.status !== "uninstalled") return null;
    const linked = (
      await tx
        .select({ siteId: connections.siteId })
        .from(connections)
        .where(and(eq(connections.platform, "shopify"), eq(connections.shopDomain, shop)))
    ).map((c) => c.siteId);
    if (linked.length > 0) {
      await tx.delete(changeItems).where(and(inArray(changeItems.siteId, linked), eq(changeItems.mode, "shopify")));
      await tx.update(siteSettings).set({ storefrontPasswordEnc: null }).where(inArray(siteSettings.siteId, linked));
      await tx.delete(connections).where(and(inArray(connections.siteId, linked), eq(connections.platform, "shopify"), eq(connections.shopDomain, shop)));
    }
    // The account keeps a remainder's tier and end date; only the store's domain and name go.
    await redactRemainders(tx as unknown as Db, shop);
    // This delivery's own id stays, so Shopify's retry of it is acknowledged as a duplicate.
    await tx.delete(shopifyWebhookEvents).where(and(eq(shopifyWebhookEvents.shopDomain, shop), ne(shopifyWebhookEvents.id, deliveryId)));
    await tx.delete(shopifyInstallations).where(and(eq(shopifyInstallations.shopDomain, shop), eq(shopifyInstallations.status, "uninstalled")));
    return linked;
  });
  if (siteIds === null) return false;
  // The connections were already disconnected by the uninstall, so the account's plan shouldn't
  // move; re-applying the site limit is one cheap, best-effort check per site.
  for (const siteId of siteIds) await afterShopifyLinkChange(db, siteId);
  return true;
}
