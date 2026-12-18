/**
 * Account deletion. In order:
 * 1. Cancels the HUI charges in the account's Shopify stores (`cancelShopifyCharges`, ruling R20),
 *    while HUI still holds the stores' tokens. This blocks: a charge that outlived the account could
 *    not be cancelled by HUI any more.
 * 2. Revokes the user's Search Console refresh tokens at Google (best effort: logged, never blocks).
 * 3. Cancels any live Stripe subscription immediately. This one blocks too: deleting the account
 *    while Stripe keeps charging would be worse than asking the user to try again.
 * 4. Deletes, in one transaction, every row the user owns: their sites and everything hanging off
 *    them, BYOK keys, WordPress and Search Console connections, Shopify connections with each
 *    store's installation and webhook ids (see deleteShopifyInstallations), the time left on
 *    Shopify plans of removed stores (`shopify_plan_remainders`), article data (with the
 *    monthly article cap's records), free audit claims, the waitlist row for their email,
 *    verification tokens, sessions, accounts and the user.
 *
 * Kept on purpose: the Stripe customer (with its invoices, needed for tax records) and HUI's
 * billing mirror (`billing_customers`, `subscriptions`), which holds only Stripe ids, plan and
 * status. Keeping the customer link also stops the cancellation webhook from re-creating it.
 *
 * Ownership: this deletes `userId` and nothing else. Callers must pass the signed-in user's own id.
 */
import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { cancelAndConfirm, clearCancelRequested, markCancelRequested, readShopifyCharge, SHOPIFY_PENDING_HOLD_MS, ShopifyChargeError } from "@/lib/billing/shopify-charge";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import {
  account,
  aiCredentials,
  articleCapUses,
  articleTopics,
  articles,
  auditReports,
  billingCustomers,
  changeItems,
  connections,
  dailyReadouts,
  findings,
  freeAuditClaims,
  gscConnections,
  gscDailyTotals,
  gscWindows,
  interviewMessages,
  pageChanges,
  pageSnapshots,
  pageState,
  runSteps,
  runs,
  session,
  shopifyInstallations,
  shopifyPlanRemainders,
  shopifyWebhookEvents,
  siteSettings,
  siteWritingProfiles,
  sites,
  subscriptions,
  user,
  verification,
  waitlist,
} from "@/lib/db/schema";
import { GOOGLE_REVOKE_URL } from "@/lib/gsc/oauth";

/** Subscription statuses that are over: nothing left to cancel. */
const ENDED = ["canceled", "incomplete_expired"];

export type StripeSubscriptionsApi = Pick<Stripe, "subscriptions">;

export interface DeleteAccountDeps {
  fetch?: typeof fetch;
  /** Defaults to the app's Stripe client when billing is configured. */
  stripe?: StripeSubscriptionsApi | null;
  /** For Shopify's Admin API; defaults to the app's guarded fetch. */
  shopifyFetch?: FetchLike;
}

/** Shopify didn't confirm that the HUI charge in `store` (its name, else its domain) is over: the account is not deleted. */
export class ShopifyCancelNotConfirmed extends Error {
  constructor(readonly store: string) {
    super("A Shopify charge could not be confirmed as cancelled");
    this.name = "ShopifyCancelNotConfirmed";
  }
}

export interface DeleteAccountResult {
  deleted: boolean;
  gscTokensRevoked: number;
  subscriptionsCanceled: number;
}

const errName = (err: unknown) => (err instanceof Error ? err.name : "unknown");

/**
 * Revokes the Search Console tokens of `siteIds` at Google (best effort: logged, never blocks).
 * A token is kept when a site outside `siteIds` (this account's or another's) uses the same
 * Google account: Google's revoke ends the whole grant, which would cut that site off too.
 */
async function revokeGscTokens(db: Db, siteIds: string[], fetchImpl: typeof fetch, label: string): Promise<number> {
  if (siteIds.length === 0) return 0;
  const rows = await db
    .select({ siteId: gscConnections.siteId, googleEmail: gscConnections.googleEmail, refreshTokenEnc: gscConnections.refreshTokenEnc })
    .from(gscConnections)
    .where(inArray(gscConnections.siteId, siteIds));
  let revoked = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    const [shared] = await db
      .select({ id: gscConnections.id })
      .from(gscConnections)
      .where(and(sql`lower(${gscConnections.googleEmail}) = ${row.googleEmail.toLowerCase()}`, notInArray(gscConnections.siteId, siteIds)))
      .limit(1);
    if (shared) continue;
    let token: string;
    try {
      token = decryptSecret(row.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(row.siteId));
    } catch (err) {
      console.warn(`${label}: unreadable Search Console token skipped (${errName(err)})`);
      continue;
    }
    if (seen.has(token)) continue;
    seen.add(token);
    try {
      const res = await fetchImpl(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) revoked++;
      else console.warn(`${label}: Google token revoke returned HTTP ${res.status}`);
    } catch (err) {
      console.warn(`${label}: Google token revoke failed (${errName(err)})`);
    }
  }
  return revoked;
}

async function cancelSubscriptions(db: Db, userId: string, stripe: StripeSubscriptionsApi | null): Promise<number> {
  const [customer] = await db.select().from(billingCustomers).where(eq(billingCustomers.accountId, userId));
  const mirrored = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(and(eq(subscriptions.accountId, userId), notInArray(subscriptions.status, ENDED)));
  if (!customer && mirrored.length === 0) return 0;
  if (!stripe) throw new Error("Billing is not configured, so the subscription can't be cancelled");

  const toCancel = new Set(mirrored.map((s) => s.id));
  if (customer) {
    // Stripe is the source of truth: the webhook mirror may lag behind.
    for await (const sub of stripe.subscriptions.list({ customer: customer.stripeCustomerId, status: "all", limit: 100 })) {
      if (ENDED.includes(sub.status)) toCancel.delete(sub.id);
      else toCancel.add(sub.id);
    }
  }
  for (const id of toCancel) await stripe.subscriptions.cancel(id);
  return toCancel.size;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Deletes `siteIds` and every row hanging off them, children first (no foreign key cascades).
 * Run inside a transaction.
 */
async function deleteSiteRows(tx: Tx, siteIds: string[]): Promise<void> {
  if (siteIds.length === 0) return;
  // runs.article_id points at articles: clear it before the articles go.
  await tx.update(runs).set({ articleId: null }).where(inArray(runs.siteId, siteIds));
  const articleIds = (await tx.select({ id: articles.id }).from(articles).where(inArray(articles.siteId, siteIds))).map((a) => a.id);
  if (articleIds.length > 0) await tx.delete(interviewMessages).where(inArray(interviewMessages.articleId, articleIds));
  // articles.run_id points at runs: articles go before runs.
  await tx.delete(articles).where(inArray(articles.siteId, siteIds));
  await tx.delete(articleCapUses).where(inArray(articleCapUses.siteId, siteIds));
  await tx.delete(siteWritingProfiles).where(inArray(siteWritingProfiles.siteId, siteIds));
  const runIds = (await tx.select({ id: runs.id }).from(runs).where(inArray(runs.siteId, siteIds))).map((r) => r.id);
  if (runIds.length > 0) {
    await tx.delete(freeAuditClaims).where(inArray(freeAuditClaims.runId, runIds));
    await tx.delete(runSteps).where(inArray(runSteps.runId, runIds));
    await tx.delete(pageSnapshots).where(inArray(pageSnapshots.runId, runIds));
    await tx.delete(findings).where(inArray(findings.runId, runIds));
    await tx.delete(auditReports).where(inArray(auditReports.runId, runIds));
    await tx.delete(pageChanges).where(inArray(pageChanges.runId, runIds));
    await tx.delete(dailyReadouts).where(inArray(dailyReadouts.runId, runIds));
    await tx.delete(changeItems).where(inArray(changeItems.sourceRunId, runIds));
    await tx.delete(articleTopics).where(inArray(articleTopics.sourceRunId, runIds));
  }
  await tx.delete(pageChanges).where(inArray(pageChanges.siteId, siteIds));
  await tx.delete(dailyReadouts).where(inArray(dailyReadouts.siteId, siteIds));
  await tx.delete(changeItems).where(inArray(changeItems.siteId, siteIds));
  await tx.delete(articleTopics).where(inArray(articleTopics.siteId, siteIds));
  await tx.delete(pageState).where(inArray(pageState.siteId, siteIds));
  await tx.delete(gscConnections).where(inArray(gscConnections.siteId, siteIds));
  await tx.delete(gscDailyTotals).where(inArray(gscDailyTotals.siteId, siteIds));
  await tx.delete(gscWindows).where(inArray(gscWindows.siteId, siteIds));
  await tx.delete(connections).where(inArray(connections.siteId, siteIds));
  await tx.delete(siteSettings).where(inArray(siteSettings.siteId, siteIds));
  await tx.delete(runs).where(inArray(runs.siteId, siteIds));
  await tx.delete(sites).where(inArray(sites.id, siteIds));
}

/**
 * Account deletion only: drops the installation (its tokens) and webhook ids of each store the
 * account's sites link to. HUI cannot uninstall the app from the store itself. A shop another
 * account's live connection still holds keeps its installation (a disconnected row keeps its shop
 * domain, so the store may have been linked elsewhere since). Removing one site is stricter
 * (`dropUnreferencedShopifyInstallations`). Run inside the transaction, before `deleteSiteRows` (it reads the sites' connections).
 */
async function deleteShopifyInstallations(tx: Tx, siteIds: string[]): Promise<void> {
  const toDelete = await ownShopsOf(tx, siteIds);
  if (toDelete.length > 0) {
    await tx.delete(shopifyWebhookEvents).where(inArray(shopifyWebhookEvents.shopDomain, toDelete));
    await tx.delete(shopifyInstallations).where(inArray(shopifyInstallations.shopDomain, toDelete));
  }
}

/** `shopsOf`, without the shops another account's live connection holds. */
async function ownShopsOf(tx: Tx | Db, siteIds: string[]): Promise<string[]> {
  const shops = await shopsOf(tx, siteIds);
  if (shops.length === 0) return [];
  const held = (
    await tx
      .select({ shop: connections.shopDomain })
      .from(connections)
      .where(
        and(
          inArray(connections.shopDomain, shops),
          eq(connections.platform, "shopify"),
          sql`${connections.status} <> 'disconnected'`,
          notInArray(connections.siteId, siteIds),
        ),
      )
  ).map((c) => c.shop);
  return shops.filter((shop) => !held.includes(shop));
}

/**
 * Account deletion only: cancels, by id and without proration, the active HUI charge of every store
 * whose installation the deletion drops (`ownShopsOf`, a disconnected store included). Each must be over (`cancelAndConfirm`), else `ShopifyCancelNotConfirmed` and nothing is
 * deleted. Each active charge's cancel is recorded first, as Cancel plan does: if the deletion stops
 * after it, the next read of the store still keeps the paid time. A store HUI was uninstalled from
 * has no charge left (Shopify ends it) and is not asked. A stored charge that is no longer active
 * may be frozen and resume, so it is cancelled too, best effort. A change the merchant hasn't
 * approved is left to expire (Shopify can't cancel it, ruling R23), but when one is on record Shopify
 * is asked first whether a charge HUI hasn't read yet is active: that one is cancelled as well. With
 * no answer, the deletion stops while the change is recent enough to have been approved
 * (`SHOPIFY_PENDING_HOLD_MS`, ruling R27); an older one blocks nothing.
 */
async function cancelShopifyCharges(db: Db, siteIds: string[], fetchImpl: FetchLike | undefined): Promise<void> {
  const shops = await ownShopsOf(db, siteIds);
  if (shops.length === 0) return;
  const rows = await db
    .select()
    .from(shopifyInstallations)
    .where(and(inArray(shopifyInstallations.shopDomain, shops), ne(shopifyInstallations.status, "uninstalled")))
    .orderBy(shopifyInstallations.installedAt, shopifyInstallations.shopDomain);
  const deps = { fetch: fetchImpl };
  for (const row of rows) {
    const { shopDomain, billingSubscriptionId: charge, billingPendingSubscriptionId: pending } = row;
    const notConfirmed = new ShopifyCancelNotConfirmed(row.shopName || shopDomain);
    if (pending && pending !== charge) {
      const active = await activeChargeId(db, shopDomain, pending, deps);
      const created = row.billingPendingCreatedAt?.getTime() ?? 0;
      if (active === undefined && Date.now() - created < SHOPIFY_PENDING_HOLD_MS) throw notConfirmed;
      if (active && active !== charge && (await cancelAndConfirm(db, shopDomain, active, { prorate: false }, deps)) !== "over") throw notConfirmed;
    }
    if (row.billingStatus !== "active") {
      if (charge) await cancelAndConfirm(db, shopDomain, charge, { prorate: false }, deps);
      continue;
    }
    if (!charge || !(await markCancelRequested(db, shopDomain, charge))) throw notConfirmed;
    const cancelled = await cancelAndConfirm(db, shopDomain, charge, { prorate: false }, deps);
    if (cancelled === "refused") await clearCancelRequested(db, shopDomain, charge);
    if (cancelled !== "over") throw notConfirmed;
  }
}

/** The store's active HUI charge by Shopify's answer now; null when there is none, undefined when Shopify can't be asked. */
async function activeChargeId(db: Db, shopDomain: string, pendingId: string, deps: { fetch?: FetchLike }): Promise<string | null | undefined> {
  try {
    const { subject } = await readShopifyCharge(db, shopDomain, { ...deps, statusOf: pendingId });
    return subject?.activeId;
  } catch (err) {
    if (!(err instanceof ShopifyChargeError)) throw err;
    return undefined;
  }
}

/** Whether the store live-linked to `siteId` holds an active HUI charge. With `lock`, its installation row stays locked. */
async function storeHoldsCharge(tx: Tx | Db, siteId: string, lock = false): Promise<boolean> {
  const [link] = await tx.select({ shop: connections.shopDomain }).from(connections).where(and(eq(connections.siteId, siteId), liveShopifyLink()));
  if (!link?.shop) return false;
  const query = tx
    .select({ status: shopifyInstallations.status, billingStatus: shopifyInstallations.billingStatus })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, link.shop));
  const [row] = await (lock ? query.for("update") : query);
  return row !== undefined && row.status !== "uninstalled" && row.billingStatus === "active";
}

/** The shop domains of the Shopify connection rows (any status) on `siteIds`. */
async function shopsOf(tx: Tx | Db, siteIds: string[]): Promise<string[]> {
  if (siteIds.length === 0) return [];
  const rows = await tx
    .select({ shop: connections.shopDomain })
    .from(connections)
    .where(and(inArray(connections.siteId, siteIds), eq(connections.platform, "shopify")));
  return [...new Set(rows.map((c) => c.shop).filter((s): s is string => !!s))];
}

/**
 * Site removal only: drops the installation (its tokens) and webhook ids of each of `shops` that
 * no connection row names any more (any account, any status), so a store whose one link went with
 * the site leaves no tokens behind. A shop still named elsewhere keeps its installation (that
 * account's own deletion or the uninstall webhook handles it). HUI calls nothing in Shopify and
 * never touches store content. Run inside the transaction, after `deleteSiteRows`.
 */
async function dropUnreferencedShopifyInstallations(tx: Tx, shops: string[]): Promise<void> {
  if (shops.length === 0) return;
  const named = (
    await tx
      .select({ shop: connections.shopDomain })
      .from(connections)
      .where(and(inArray(connections.shopDomain, shops), eq(connections.platform, "shopify")))
  ).map((c) => c.shop);
  const toDelete = shops.filter((shop) => !named.includes(shop));
  if (toDelete.length === 0) return;
  await tx.delete(shopifyWebhookEvents).where(inArray(shopifyWebhookEvents.shopDomain, toDelete));
  await tx.delete(shopifyInstallations).where(inArray(shopifyInstallations.shopDomain, toDelete));
}

export type DeleteSiteResult = { deleted: true; gscTokensRevoked: number } | { deleted: false; reason: "not_found" | "busy" | "store_billed" };

/**
 * Removes one site from its owner's account: revokes its Search Console token at Google (unless
 * another site uses the same Google account) and deletes the site and everything hanging off it.
 * A Shopify store whose only connection row was this site's loses its installation (tokens) and
 * webhook ids too; nothing is sent to Shopify.
 * Refused while one of its runs is queued or running, so no worker writes to rows being deleted, and
 * while its store holds a live HUI charge (`store_billed`, ruling R20): without the store's tokens
 * HUI could not cancel it any more.
 *
 * Ownership: deletes `siteId` only when `userId` owns it. Callers must pass the signed-in user's own id.
 */
export async function deleteSite(db: Db, userId: string, siteId: string, deps: Pick<DeleteAccountDeps, "fetch"> = {}): Promise<DeleteSiteResult> {
  const [site] = await db.select({ id: sites.id }).from(sites).where(and(eq(sites.id, siteId), eq(sites.accountId, userId)));
  if (!site) return { deleted: false, reason: "not_found" };
  const [active] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), inArray(runs.status, ["queued", "running"])))
    .limit(1);
  if (active) return { deleted: false, reason: "busy" };
  if (await storeHoldsCharge(db, siteId)) return { deleted: false, reason: "store_billed" };
  const gscTokensRevoked = await revokeGscTokens(db, [siteId], deps.fetch ?? fetch, "site removal");
  const refused = await db.transaction(async (tx): Promise<"busy" | "store_billed" | null> => {
    // The account's charge lock, then the store's row: a charge being created or stored finishes first.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${userId}`}))`);
    if (await storeHoldsCharge(tx, siteId, true)) return "store_billed";
    // Re-checked inside the transaction: a run started meanwhile keeps the site.
    const [started] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.siteId, siteId), inArray(runs.status, ["queued", "running"])))
      .limit(1);
    if (started) return "busy";
    const shops = await shopsOf(tx, [siteId]);
    await deleteSiteRows(tx, [siteId]);
    await dropUnreferencedShopifyInstallations(tx, shops);
    return null;
  });
  return refused ? { deleted: false, reason: refused } : { deleted: true, gscTokensRevoked };
}

export async function deleteAccount(db: Db, userId: string, deps: DeleteAccountDeps = {}): Promise<DeleteAccountResult> {
  const [owner] = await db.select({ id: user.id, email: user.email }).from(user).where(eq(user.id, userId));
  if (!owner) return { deleted: false, gscTokensRevoked: 0, subscriptionsCanceled: 0 };

  const siteIds = (await db.select({ id: sites.id }).from(sites).where(eq(sites.accountId, userId))).map((s) => s.id);
  await cancelShopifyCharges(db, siteIds, deps.shopifyFetch);
  const gscTokensRevoked = await revokeGscTokens(db, siteIds, deps.fetch ?? fetch, "account deletion");
  const stripe = deps.stripe !== undefined ? deps.stripe : isBillingConfigured() ? getStripe() : null;
  const subscriptionsCanceled = await cancelSubscriptions(db, userId, stripe);

  await db.transaction(async (tx) => {
    // No foreign key here cascades except session/account -> user, so children go first.
    await deleteShopifyInstallations(tx, siteIds);
    await deleteSiteRows(tx, siteIds);
    await tx.delete(freeAuditClaims).where(eq(freeAuditClaims.userId, userId));
    await tx.delete(aiCredentials).where(eq(aiCredentials.accountId, userId));
    await tx.delete(shopifyPlanRemainders).where(eq(shopifyPlanRemainders.accountId, userId));
    await tx.delete(waitlist).where(sql`lower(${waitlist.email}) = ${owner.email.toLowerCase()}`);
    await tx.delete(verification).where(or(eq(verification.value, userId), sql`lower(${verification.identifier}) = ${owner.email.toLowerCase()}`));
    await tx.delete(session).where(eq(session.userId, userId));
    await tx.delete(account).where(eq(account.userId, userId));
    await tx.delete(user).where(eq(user.id, userId));
  });

  return { deleted: true, gscTokensRevoked, subscriptionsCanceled };
}
