/**
 * Account deletion. In order:
 * 1. Revokes the user's Search Console refresh tokens at Google (best effort: logged, never blocks).
 * 2. Cancels any live Stripe subscription immediately. This one does block: deleting the account
 *    while Stripe keeps charging would be worse than asking the user to try again.
 * 3. Deletes, in one transaction, every row the user owns: their sites and everything hanging off
 *    them, BYOK keys, WordPress, Shopify (installation and webhook ids) and Search Console connections, article data (with the monthly
 *    article cap's records), free audit claims, the waitlist row for their email, verification
 *    tokens, sessions, accounts and the user.
 *
 * Kept on purpose: the Stripe customer (with its invoices, needed for tax records) and HUI's
 * billing mirror (`billing_customers`, `subscriptions`), which holds only Stripe ids, plan and
 * status. Keeping the customer link also stops the cancellation webhook from re-creating it.
 *
 * Ownership: this deletes `userId` and nothing else. Callers must pass the signed-in user's own id.
 */
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { getStripe, isBillingConfigured } from "@/lib/billing/stripe";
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
}

export interface DeleteAccountResult {
  deleted: boolean;
  gscTokensRevoked: number;
  subscriptionsCanceled: number;
}

const errName = (err: unknown) => (err instanceof Error ? err.name : "unknown");

async function revokeGscTokens(db: Db, userId: string, siteIds: string[], fetchImpl: typeof fetch): Promise<number> {
  if (siteIds.length === 0) return 0;
  const rows = await db
    .select({ siteId: gscConnections.siteId, googleEmail: gscConnections.googleEmail, refreshTokenEnc: gscConnections.refreshTokenEnc })
    .from(gscConnections)
    .where(inArray(gscConnections.siteId, siteIds));
  let revoked = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    // Google's revoke ends the whole grant for this Google account: skip it while another user's
    // site still uses the same Google account.
    const [shared] = await db
      .select({ id: gscConnections.id })
      .from(gscConnections)
      .innerJoin(sites, eq(sites.id, gscConnections.siteId))
      .where(and(sql`lower(${gscConnections.googleEmail}) = ${row.googleEmail.toLowerCase()}`, sql`${sites.accountId} <> ${userId}`))
      .limit(1);
    if (shared) continue;
    let token: string;
    try {
      token = decryptSecret(row.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(row.siteId));
    } catch (err) {
      console.warn(`account deletion: unreadable Search Console token skipped (${errName(err)})`);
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
      else console.warn(`account deletion: Google token revoke returned HTTP ${res.status}`);
    } catch (err) {
      console.warn(`account deletion: Google token revoke failed (${errName(err)})`);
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

export async function deleteAccount(db: Db, userId: string, deps: DeleteAccountDeps = {}): Promise<DeleteAccountResult> {
  const [owner] = await db.select({ id: user.id, email: user.email }).from(user).where(eq(user.id, userId));
  if (!owner) return { deleted: false, gscTokensRevoked: 0, subscriptionsCanceled: 0 };

  const siteIds = (await db.select({ id: sites.id }).from(sites).where(eq(sites.accountId, userId))).map((s) => s.id);
  const gscTokensRevoked = await revokeGscTokens(db, userId, siteIds, deps.fetch ?? fetch);
  const stripe = deps.stripe !== undefined ? deps.stripe : isBillingConfigured() ? getStripe() : null;
  const subscriptionsCanceled = await cancelSubscriptions(db, userId, stripe);

  await db.transaction(async (tx) => {
    // No foreign key here cascades except session/account -> user, so children go first.
    if (siteIds.length > 0) {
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
      // The account's stores: drop each installation (its tokens) and its webhook ids. HUI cannot
      // uninstall the app from the store itself.
      const shops = (
        await tx.select({ shop: connections.shopDomain }).from(connections).where(and(inArray(connections.siteId, siteIds), eq(connections.platform, "shopify")))
      )
        .map((c) => c.shop)
        .filter((s): s is string => !!s);
      // A shop another account's live connection still holds keeps its installation (a
      // disconnected row keeps its shop domain, so it may have been linked elsewhere since).
      const held =
        shops.length === 0
          ? []
          : (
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
      const toDelete = shops.filter((shop) => !held.includes(shop));
      if (toDelete.length > 0) {
        await tx.delete(shopifyWebhookEvents).where(inArray(shopifyWebhookEvents.shopDomain, toDelete));
        await tx.delete(shopifyInstallations).where(inArray(shopifyInstallations.shopDomain, toDelete));
      }
      await tx.delete(connections).where(inArray(connections.siteId, siteIds));
      await tx.delete(siteSettings).where(inArray(siteSettings.siteId, siteIds));
      await tx.delete(runs).where(inArray(runs.siteId, siteIds));
      await tx.delete(sites).where(inArray(sites.id, siteIds));
    }
    await tx.delete(freeAuditClaims).where(eq(freeAuditClaims.userId, userId));
    await tx.delete(aiCredentials).where(eq(aiCredentials.accountId, userId));
    await tx.delete(waitlist).where(sql`lower(${waitlist.email}) = ${owner.email.toLowerCase()}`);
    await tx.delete(verification).where(or(eq(verification.value, userId), sql`lower(${verification.identifier}) = ${owner.email.toLowerCase()}`));
    await tx.delete(session).where(eq(session.userId, userId));
    await tx.delete(account).where(eq(account.userId, userId));
    await tx.delete(user).where(eq(user.id, userId));
  });

  return { deleted: true, gscTokensRevoked, subscriptionsCanceled };
}
