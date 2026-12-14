import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions } from "@/lib/db/schema";
import { ACCESS_STATUSES, currentAccessSubscription, getAccountEntitlementById } from "@/lib/billing/entitlement";
import { extraSitesFor, lookupKey, planFromLookupKey, type Interval } from "@/lib/billing/plans";

/**
 * Advisory-lock key shared by "Add a site" and enforceSiteLimit: one account's adds and pauses
 * never interleave, so the count a decision is based on cannot change under it.
 */
export function siteLockKey(accountId: string): string {
  return `add-site:${accountId}`;
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

/**
 * Pauses the newest sites over the account's plan limit and resumes paused sites that fit again.
 * The oldest L sites (createdAt, then id) stay active; the rest are paused (never deleted,
 * `dailyEnabled` untouched). Unlimited (Agency) resumes everything. An account with no plan is
 * left alone: daily runs are already off, and pausing would scramble the order on re-subscribe.
 * Makes no Stripe calls. The webhook mirror calls it inside its transaction (passed as `db`);
 * it opens its own (nested) transaction to hold the per-account site lock.
 */
export async function enforceSiteLimit(db: Db, accountId: string): Promise<{ paused: string[]; resumed: string[] }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${siteLockKey(accountId)}))`);
    const t = tx as unknown as Db;
    const e = await getAccountEntitlementById(t, accountId);
    if (e.source === "none") return { paused: [], resumed: [] };

    const owned = await t
      .select({ id: sites.id, pausedAt: sites.pausedAt })
      .from(sites)
      .where(eq(sites.accountId, accountId))
      .orderBy(asc(sites.createdAt), asc(sites.id));
    const limit = e.siteLimit ?? owned.length;
    const resumed = owned.slice(0, limit).filter((s) => s.pausedAt !== null).map((s) => s.id);
    const paused = owned.slice(limit).filter((s) => s.pausedAt === null).map((s) => s.id);

    if (resumed.length > 0) await t.update(sites).set({ pausedAt: null }).where(inArray(sites.id, resumed));
    if (paused.length > 0) await t.update(sites).set({ pausedAt: new Date() }).where(inArray(sites.id, paused));
    return { paused, resumed };
  });
}

export type ExtraSiteDeps = { stripe: Stripe };

/**
 * Sets the Agency extra-site item's quantity to `active sites - 10` (prorated): creates the item
 * when missing, deletes it at 0, writes nothing when Stripe already matches. On any other plan a
 * leftover extra-site item (mirror `extraSites > 0`) is deleted. No-op without an access
 * subscription (beta has no Stripe subscription).
 *
 * Concurrency: a per-account advisory lock is held (in a transaction) from the site count through
 * the Stripe write, so two syncs cannot interleave and write a stale quantity; each sync counts
 * after its own add committed, so the last one to run writes the final count. No idempotency key:
 * a key derived from the quantity would replay an old response when the count returns to an
 * earlier value within Stripe's 24 h key window.
 */
export async function syncAgencyExtraSites(db: Db, accountId: string, deps: ExtraSiteDeps): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agency-extra-sites:${accountId}`}))`);
    const t = tx as unknown as Db;
    const sub = await currentAccessSubscription(t, accountId);
    if (!sub) return;
    if (sub.plan !== "agency") {
      // Left Agency with the extra-site item still attached: remove it so it stops billing.
      // The mirror's extraSites says whether Stripe has one, so other plans cost no Stripe call.
      if (sub.extraSites === 0) return;
      const live = await deps.stripe.subscriptions.retrieve(sub.id);
      for (const item of live.items.data) {
        if (item.price.lookup_key && planFromLookupKey(item.price.lookup_key)?.plan === "agency_extra_site") {
          await deps.stripe.subscriptionItems.del(item.id, { proration_behavior: "create_prorations" });
        }
      }
      return;
    }

    const [{ n }] = await t
      .select({ n: sql<number>`count(*)::int` })
      .from(sites)
      .where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt)));
    const quantity = extraSitesFor("agency", n);

    const live = await deps.stripe.subscriptions.retrieve(sub.id);
    let interval: Interval = sub.interval;
    let extra: Stripe.SubscriptionItem | null = null;
    for (const item of live.items.data) {
      const mapped = item.price.lookup_key ? planFromLookupKey(item.price.lookup_key) : null;
      if (!mapped) continue;
      if (mapped.plan === "agency_extra_site") extra ??= item;
      else interval = mapped.interval;
    }

    if (extra) {
      if (quantity === 0) {
        await deps.stripe.subscriptionItems.del(extra.id, { proration_behavior: "create_prorations" });
      } else if (extra.quantity !== quantity) {
        await deps.stripe.subscriptionItems.update(extra.id, { quantity, proration_behavior: "create_prorations" });
      }
      return;
    }
    if (quantity === 0) return;
    const key = lookupKey("agency_extra_site", interval);
    const prices = await deps.stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
    const price = prices.data.find((p) => p.lookup_key === key);
    if (!price) throw new Error(`No active Stripe price for ${key}`);
    await deps.stripe.subscriptionItems.create({ subscription: sub.id, price: price.id, quantity, proration_behavior: "create_prorations" });
  });
}

/**
 * Nightly repair: re-syncs every account with an Agency subscription, or any other plan whose
 * mirror still shows extra sites (covers a failed sync after "Add a site", upgrades that resumed
 * paused sites, and an extra-site item left behind after leaving Agency). One account's
 * failure is logged (error name only) and never stops the rest.
 */
export async function sweepAgencyExtraSites(db: Db, deps: ExtraSiteDeps): Promise<{ synced: number; failed: number }> {
  const rows = await db
    .selectDistinct({ accountId: subscriptions.accountId })
    .from(subscriptions)
    .where(
      and(
        inArray(subscriptions.status, [...ACCESS_STATUSES]),
        or(eq(subscriptions.plan, "agency"), gt(subscriptions.extraSites, 0)),
      ),
    );
  let synced = 0;
  let failed = 0;
  for (const { accountId } of rows) {
    try {
      await syncAgencyExtraSites(db, accountId, deps);
      synced += 1;
    } catch (err) {
      failed += 1;
      console.error("agency extra-site sync failed:", errName(err));
    }
  }
  return { synced, failed };
}
