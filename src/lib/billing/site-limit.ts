import { and, asc, eq, gt, inArray, isNull, not, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions } from "@/lib/db/schema";
import { LIVE_SHOPIFY_LINK_C } from "@/lib/connectors/shopify-links";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { ACCESS_STATUSES, currentAccessSubscription, getAccountEntitlementById } from "@/lib/billing/entitlement";
import { extraSitesFor, lookupKey, planFromPrice, SUBSCRIPTION_RETRIEVE_PARAMS, type Interval } from "@/lib/billing/plans";

/**
 * Advisory-lock key shared by "Add a site" and enforceSiteLimit: one account's adds and pauses
 * never interleave, so the count a decision is based on cannot change under it.
 */
export function siteLockKey(accountId: string): string {
  return `add-site:${accountId}`;
}

/**
 * True (as SQL) for a site linked to a Shopify store (a live Shopify connection, whether or not the
 * store has chosen its plan yet). Such a site is billed by Shopify: it is outside the Stripe site
 * count, the Agency extra-site quantity and the plan's site limit. Written out qualified: in a
 * single-table select Drizzle renders columns unqualified, and a bare "id" inside the subquery
 * would be the connection's.
 */
export const shopifyLinkedSite = sql<boolean>`exists (select 1 from "connections" c where c.site_id = "sites"."id" and ${LIVE_SHOPIFY_LINK_C})`;

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

/**
 * Pauses the newest sites over the account's plan limit and resumes paused sites that fit again.
 * The oldest L sites (createdAt, then id) stay active; the rest are paused (never deleted,
 * `dailyEnabled` untouched). Unlimited (Agency) resumes everything. An account with no plan is
 * left alone: daily runs are already off, and pausing would scramble the order on re-subscribe.
 *
 * A site linked to a Shopify store (a live Shopify connection, whether or not the store has
 * chosen its plan yet) is billed by Shopify: it is left out of the count, never paused for the
 * limit, and resumed when it was, whatever the account's own plan. The limit applies to the rest.
 *
 * Makes no Stripe calls. The webhook mirror calls it inside its transaction (passed as `db`);
 * it opens its own (nested) transaction to hold the per-account site lock. `paused_at` is the
 * database's `now()` (the transaction start), so every write in one transaction shares one time
 * and app-server clock skew can't reorder pauses.
 */
export async function enforceSiteLimit(db: Db, accountId: string): Promise<{ paused: string[]; resumed: string[] }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${siteLockKey(accountId)}))`);
    const t = tx as unknown as Db;
    const owned = await t
      .select({
        id: sites.id,
        pausedAt: sites.pausedAt,
        shopify: shopifyLinkedSite,
      })
      .from(sites)
      .where(eq(sites.accountId, accountId))
      .orderBy(asc(sites.createdAt), asc(sites.id));
    const resumed = owned.filter((s) => s.shopify && s.pausedAt !== null).map((s) => s.id);
    const paused: string[] = [];

    const e = await getAccountEntitlementById(t, accountId);
    if (e.source !== "none") {
      const counted = owned.filter((s) => !s.shopify);
      const limit = e.siteLimit ?? counted.length;
      resumed.push(...counted.slice(0, limit).filter((s) => s.pausedAt !== null).map((s) => s.id));
      paused.push(...counted.slice(limit).filter((s) => s.pausedAt === null).map((s) => s.id));
    }

    if (resumed.length > 0) await t.update(sites).set({ pausedAt: null }).where(inArray(sites.id, resumed));
    if (paused.length > 0) await t.update(sites).set({ pausedAt: sql`now()` }).where(inArray(sites.id, paused));
    return { paused, resumed };
  });
}

export type ExtraSiteDeps = { stripe: Stripe };

const isExtraSiteItem = (item: Stripe.SubscriptionItem) => planFromPrice(item.price)?.plan === "agency_extra_site";

/**
 * More extra sites are charged now, prorated (`always_invoice`): on an annual subscription a
 * `create_prorations` charge would wait for the yearly renewal, or never come if the subscription
 * ends first. A declined card still applies the quantity and moves the subscription to past_due
 * (`allow_incomplete`), so Stripe's retries and the owner's payment-failed email follow as usual.
 * Fewer extra sites stay `create_prorations`: a credit on the next invoice.
 */
const CHARGE_NOW = { proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" } as const;

/**
 * Sets the Agency extra-site quantity to `active sites - 10` (prorated: an increase is charged now,
 * a decrease is credited on the next invoice; see `CHARGE_NOW`). Converges on exactly one
 * extra-site item on the base item's interval: any other extra-site item (a duplicate, or one on the
 * other interval) is deleted first; the kept one gets the right quantity, or is created when none
 * fits; at 0 every extra-site item is deleted. Writes nothing when Stripe already matches. On any
 * other plan a leftover extra-site item (mirror `extraSites > 0`) is deleted. No-op without an
 * access subscription (beta has no Stripe subscription), and while the subscription has a pending
 * update (a paid plan change waiting for payment), which any item write would discard.
 *
 * Concurrency: a per-account advisory lock is held (in a transaction) from the site count through
 * the Stripe writes, so two syncs cannot interleave and write a stale quantity; each sync counts
 * after its own add committed, so the last one to run writes the final count. Every Stripe call
 * under the lock is bounded (`IN_LOCK_STRIPE_OPTIONS`). No idempotency key: a key derived from the
 * quantity would replay an old response when the count returns to an earlier value within
 * Stripe's 24 h key window.
 */
export async function syncAgencyExtraSites(db: Db, accountId: string, deps: ExtraSiteDeps): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agency-extra-sites:${accountId}`}))`);
    const t = tx as unknown as Db;
    const sub = await currentAccessSubscription(t, accountId);
    if (!sub) return;
    const del = (id: string) => deps.stripe.subscriptionItems.del(id, { proration_behavior: "create_prorations" }, IN_LOCK_STRIPE_OPTIONS);
    if (sub.plan !== "agency") {
      // Left Agency with the extra-site item still attached: remove it so it stops billing.
      // The mirror's extraSites says whether Stripe has one, so other plans cost no Stripe call.
      if (sub.extraSites === 0) return;
      const live = await deps.stripe.subscriptions.retrieve(sub.id, SUBSCRIPTION_RETRIEVE_PARAMS, IN_LOCK_STRIPE_OPTIONS);
      if (live.pending_update) return;
      for (const item of live.items.data) if (isExtraSiteItem(item)) await del(item.id);
      return;
    }

    const [{ n }] = await t
      .select({ n: sql<number>`count(*)::int` })
      .from(sites)
      .where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt), not(shopifyLinkedSite)));
    const quantity = extraSitesFor("agency", n);

    const live = await deps.stripe.subscriptions.retrieve(sub.id, SUBSCRIPTION_RETRIEVE_PARAMS, IN_LOCK_STRIPE_OPTIONS);
    // A plan change waiting for payment: writing an item now would discard it. Its applied or
    // expired webhook syncs again.
    if (live.pending_update) return;
    let interval: Interval = sub.interval;
    const extras: { item: Stripe.SubscriptionItem; interval: Interval }[] = [];
    for (const item of live.items.data) {
      const mapped = planFromPrice(item.price);
      if (!mapped) continue;
      if (mapped.plan === "agency_extra_site") extras.push({ item, interval: mapped.interval });
      else interval = mapped.interval;
    }

    // Keep one item on the base interval (preferring one that already has the right quantity).
    const onInterval = extras.filter((e) => e.interval === interval).map((e) => e.item);
    const keep = quantity === 0 ? null : (onInterval.find((i) => i.quantity === quantity) ?? onInterval[0] ?? null);
    // Deletes first: Stripe refuses a second item on the other interval, and a duplicate would bill twice.
    for (const e of extras) if (e.item !== keep) await del(e.item.id);
    if (keep) {
      if (keep.quantity !== quantity) {
        const proration = quantity > (keep.quantity ?? 0) ? CHARGE_NOW : ({ proration_behavior: "create_prorations" } as const);
        await deps.stripe.subscriptionItems.update(keep.id, { quantity, ...proration }, IN_LOCK_STRIPE_OPTIONS);
      }
      return;
    }
    if (quantity === 0) return;
    const key = lookupKey("agency_extra_site", interval);
    const prices = await deps.stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 }, IN_LOCK_STRIPE_OPTIONS);
    const price = prices.data.find((p) => p.lookup_key === key);
    if (!price) throw new Error(`No active Stripe price for ${key}`);
    await deps.stripe.subscriptionItems.create(
      { subscription: sub.id, price: price.id, quantity, ...CHARGE_NOW },
      IN_LOCK_STRIPE_OPTIONS,
    );
  });
}

/** Stop starting new accounts after this long; well inside the dispatch task's maxDuration. */
export const SWEEP_BUDGET_MS = 60_000;

export type SweepOptions = {
  /** Time budget in ms (default 60 s). An account already started always finishes. */
  budgetMs?: number;
  /** Clock in epoch ms (injected in tests). Also picks the night's rotation. */
  now?: () => number;
};

/**
 * Nightly repair: re-syncs every account with an Agency subscription, or any other plan whose
 * mirror still shows extra sites (covers a failed sync after "Add a site", upgrades that resumed
 * paused sites, and an extra-site item left behind after leaving Agency). One account's failure is
 * logged (error name only) and never stops the rest.
 *
 * Bounded: no new account is started once `budgetMs` has passed; the rest are deferred to the next
 * night. Order:
 * 1. accounts whose mirror disagrees with their active sites (Agency with the wrong `extraSites`,
 *    or another plan with `extraSites > 0`): these are known to need a write;
 * 2. the rest, by account id, rotated one place per night (day number mod count), so each one is
 *    first in line at least once every N nights even if the budget fits a single account.
 * Without a "last swept" column this is the fairest order that needs no stored state.
 */
export async function sweepAgencyExtraSites(
  db: Db,
  deps: ExtraSiteDeps,
  opts: SweepOptions = {},
): Promise<{ synced: number; failed: number; deferred: number }> {
  const now = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? SWEEP_BUDGET_MS;
  const started = now();
  const active = db
    .select({ accountId: sites.accountId, n: sql<number>`count(*)::int`.as("n") })
    .from(sites)
    .where(and(isNull(sites.pausedAt), not(shopifyLinkedSite)))
    .groupBy(sites.accountId)
    .as("active");
  const rows = await db
    .select({ accountId: subscriptions.accountId, plan: subscriptions.plan, extraSites: subscriptions.extraSites, active: sql<number>`coalesce(${active.n}, 0)::int` })
    .from(subscriptions)
    .leftJoin(active, eq(active.accountId, subscriptions.accountId))
    .where(
      and(
        inArray(subscriptions.status, [...ACCESS_STATUSES]),
        or(eq(subscriptions.plan, "agency"), gt(subscriptions.extraSites, 0)),
      ),
    )
    .orderBy(asc(subscriptions.accountId));

  const drifted = new Set<string>();
  const ids: string[] = [];
  for (const r of rows) {
    if (ids.includes(r.accountId)) continue;
    ids.push(r.accountId);
    const due = r.plan === "agency" ? extraSitesFor("agency", r.active) : 0;
    if (r.extraSites !== due) drifted.add(r.accountId);
  }
  const rest = ids.filter((id) => !drifted.has(id));
  const offset = rest.length > 0 ? Math.floor(started / 86_400_000) % rest.length : 0;
  const order = [...ids.filter((id) => drifted.has(id)), ...rest.slice(offset), ...rest.slice(0, offset)];

  let synced = 0;
  let failed = 0;
  for (const accountId of order) {
    if (now() - started >= budgetMs) break;
    try {
      await syncAgencyExtraSites(db, accountId, deps);
      synced += 1;
    } catch (err) {
      failed += 1;
      console.error("agency extra-site sync failed:", errName(err));
    }
  }
  const deferred = order.length - synced - failed;
  console.log(`agency extra-site sweep: ${synced} synced, ${failed} failed, ${deferred} deferred to the next night`);
  return { synced, failed, deferred };
}
