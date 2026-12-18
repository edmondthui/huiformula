/**
 * Billing for stores that pay for HUI through Shopify (spec D12: HUI creates the charge through
 * the Billing API, `shopify-charge.ts`).
 *
 * Whether a store pays is what HUI's own Admin API read (`readShopifyCharge`, with the store's
 * token) last said, stored on the installation (`billingStatus`, `billingPlan` as a tier,
 * `billingInterval`, `billingPeriodEnd`, `billingSubscriptionId`, `billingTest`,
 * `billingCheckedAt`). Nothing else grants it: not the return link's parameters, not a webhook
 * body (both are only signals to read again). A failed read never changes the stored answer; an
 * error is never read as "no charge". A store whose token HUI can't use (installation `error`)
 * keeps its stored answer and is not asked.
 *
 * An approved change that Shopify bills later (a downgrade) is reported active at once (Ruling R4),
 * so HUI works out when it is first billed (`replacement`): until then the charge gives no tier and
 * the tier being left is kept as a plan remainder to the old stored cycle end (spec D4).
 *
 * Logs carry the error's name and the shop domain only: never a token or a subscription id.
 */
import { and, asc, eq, gt, inArray, isNull, lt, lte, notExists, or, sql, type SQL } from "drizzle-orm";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { auditReports, connections, dailyReadouts, runs, shopifyCreatedCharges, shopifyInstallations, shopifyPlanRemainders, sites, stripeEvents } from "@/lib/db/schema";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { sendEmail as defaultSendEmail } from "@/lib/email/send";
import { shopifyApp } from "@/lib/connectors/shopify-oauth";
import { getSiteEntitlementById, hasPaidAccess } from "./entitlement";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { enforceSiteLimit, siteLockKey } from "./site-limit";
import { handOffFirstAudit, queueFirstAudit } from "@/lib/dashboard/add-site";
import { utcDay } from "@/lib/free-audit/spend";
import { billsLater, PLAN_RANK, shopifyDefers } from "./plans";
import { accountBillingStore, storedShopifyTier } from "./shopify-account-plan";
import { cancelShopifyChargeById, readShopifyCharge, SHOPIFY_CHARGE_GONE, SHOPIFY_PENDING_HOLD_MS, type ShopifyCharge } from "./shopify-charge";
import { clearRemaindersBelow, clearSupersededRemainder, grantRemainder, remainderFromStored, rolledCycleEnd } from "./shopify-remainder";
import { shopifyDuplicateChargeAlertEmail, type Email } from "./notify";

export { SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";

/** A stored answer older than this is re-checked by the daily sweep. */
export const SHOPIFY_BILLING_STALE_MS = 6 * 60 * 60_000;
/** Never ask the Admin API about one store's plan more often than this. */
export const SHOPIFY_BILLING_MIN_GAP_MS = 30_000;
/** Settings re-checks a linked store whose stored answer is "none" this often: a plan chosen a moment ago shows within a minute. */
export const SHOPIFY_BILLING_UNPAID_RECHECK_MS = 60_000;
/** Installation states whose plan is checked: the Admin API needs the store's token, so only an `active` one. */
const BILLING_CHECKED_STATES: ("active" | "error" | "uninstalled")[] = ["active"];
/** How many stores one sweep checks. */
export const SHOPIFY_BILLING_SWEEP_LIMIT = 200;

export type StartAudit = { dailyTokenCap: number; enqueue: (runId: string) => Promise<void> };

type RefreshOpts = {
  fetch?: FetchLike;
  now?: Date;
  maxAgeMs?: number;
  startAudit?: StartAudit;
  planChanged?: boolean;
  /** Sends the operator alert for a duplicate charge. Defaults to the app's email sender. */
  sendEmail?: (email: Email) => Promise<void>;
};

/** A second store's newly active charge while another store of the account already bills it. */
type Duplicate = { accountId: string; billingShop: string; subscriptionId: string; alertMarker: string | null };

/**
 * Reads the store's HUI charge from the Admin API and stores the answer.
 *
 * - no installation, or one not `active` (in `error` the token can't be used) → `"unknown"`,
 *   nothing written, no request;
 * - checked less than `maxAgeMs` ago (default and minimum `SHOPIFY_BILLING_MIN_GAP_MS`) → the stored answer, no request;
 * - a check of this store was already attempted (successful or not) less than
 *   `SHOPIFY_BILLING_MIN_GAP_MS` ago, whatever the caller's `maxAgeMs` → the stored answer, no request
 *   (`planChanged`, Shopify's signed plan-change webhook, or HUI's own cancel of the store's charge
 *   that has just succeeded: neither gap applies). The attempt is claimed with one conditional update of
 *   `billingAttemptedAt` before the request, so concurrent callers make one request between them,
 *   and a failing Admin API is asked at most once per gap per store;
 * - the read fails → `"unknown"`, the stored answer untouched (`readShopifyCharge` logs the error's name and the shop);
 * - else the answer is written (an older answer never overwrites a newer one): status, tier,
 *   interval, cycle end and test flag (cleared when there is no charge) and subscription id (kept
 *   when there is none, so a frozen charge that resumes is recognised).
 *
 * When the active subscription id differs from the stored one, in the same transaction:
 * `replacement` says, from the record of how HUI created the charge and the charge it really
 * replaced, when Shopify first bills it and what the replaced charge leaves. For the account of the
 * store's live link: a charge billed now deletes the remainders below it, one at or above it stays
 * (it was paid for, ruling R18); one billed later deletes none. What the replaced charge leaves is
 * granted, whether or not the new charge is the stored pending one: the merchant can approve a page
 * HUI no longer has the id of (R23). The
 * pending id is then cleared; it is also cleared when
 * Shopify reports it declined, expired or cancelled or no longer knows it, or when it is older
 * than `SHOPIFY_PENDING_HOLD_MS`; only the id this read was about (or the one that became active)
 * is ever cleared. An unchanged subscription id (a frozen charge that resumed too) touches no remainder. A store relinked to another
 * account during the read gets its own row written and no remainder or duplicate work.
 *
 * When "Cancel plan" asked Shopify to cancel the stored charge and never learned the outcome
 * (`billingCancelRequestedId`), the same read asks for that charge's status. The stored row then
 * leaves its remainder in the transaction that stores "none", only when the id asked for is still
 * the stored one, Shopify reports it `CANCELLED`, no charge is active, and the account still owns
 * the store's live link. The id is cleared then, and when a different charge is active. A charge
 * that is only frozen leaves nothing.
 *
 * A newly active charge in a store while another store is the account's billing store for charges
 * of the same kind (`accountBillingStore`, from the answers stored before this write; a real charge and
 * a test charge are never duplicates of each other, ruling R22), and that HUI did not create
 * here (it is not the store's pending id), is a duplicate: it is stored as none with its id kept in
 * `billingDuplicateId` until it is known to have ended, cancelled with a prorated credit, and the
 * operator is alerted once.
 *
 * When the status, the test flag or the store's effective tier (its charge, or its own unexpired
 * remainder if higher) changed, the account's remainders were cleared, or Shopify has begun to bill the
 * charge since the last answer, `enforceSiteLimit` runs for the account
 * and, when the account has paid access, the first audit of each never-audited site starts
 * (handed off with `startAudit`, or left queued for the hourly release). A charge HUI doesn't
 * recognise is stored as Starter and logged (shop only).
 */
export async function refreshShopifyBilling(db: Db, shopDomain: string, opts: RefreshOpts = {}): Promise<"active" | "none" | "unknown"> {
  const now = opts.now ?? new Date();
  // Shopify's signed `app_subscriptions/update` says the plan just changed: ask whatever the last
  // check or attempt (Shopify bounds how often it sends these; nothing a browser can trigger).
  const gapMs = opts.planChanged ? 0 : SHOPIFY_BILLING_MIN_GAP_MS;
  const [install] = await db
    .select({
      status: shopifyInstallations.status,
      billingStatus: shopifyInstallations.billingStatus,
      billingCheckedAt: shopifyInstallations.billingCheckedAt,
      pendingId: shopifyInstallations.billingPendingSubscriptionId,
      cancelId: shopifyInstallations.billingCancelRequestedId,
    })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shopDomain));
  if (!install || !BILLING_CHECKED_STATES.includes(install.status)) return "unknown";

  const maxAge = Math.max(opts.maxAgeMs ?? SHOPIFY_BILLING_MIN_GAP_MS, gapMs);
  if (install.billingCheckedAt && now.getTime() - install.billingCheckedAt.getTime() < maxAge) return install.billingStatus;

  // Claim the attempt before asking: one conditional write, so concurrent callers and callers
  // after a failed check (which stores no answer) can't send another request inside the gap.
  // The gap is always the minimum, never the caller's maxAge: a failed check may be retried soon.
  const [claimed] = await db
    .update(shopifyInstallations)
    .set({ billingAttemptedAt: now })
    .where(
      and(
        eq(shopifyInstallations.shopDomain, shopDomain),
        inArray(shopifyInstallations.status, BILLING_CHECKED_STATES),
        or(isNull(shopifyInstallations.billingAttemptedAt), lte(shopifyInstallations.billingAttemptedAt, new Date(now.getTime() - gapMs))),
      ),
    )
    .returning({ shopDomain: shopifyInstallations.shopDomain });
  if (!claimed) return install.billingStatus;

  let read: Awaited<ReturnType<typeof readShopifyCharge>>;
  try {
    read = await readShopifyCharge(db, shopDomain, { fetch: opts.fetch, now, pendingId: install.pendingId, statusOf: install.cancelId });
  } catch {
    return "unknown";
  }
  // The pending charge HUI asked about will never become active: Shopify declined, expired or
  // cancelled it, or no longer knows it.
  const pendingGone = install.pendingId !== null && read.pendingStatus !== undefined && (read.pendingStatus === null || SHOPIFY_CHARGE_GONE.has(read.pendingStatus));

  const outcome = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [linked] = await liveLink(t, shopDomain);
    // The account's charge lock first (as createShopifyCharge takes it), then the store's row.
    if (linked) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${linked.accountId}`}))`);
    // Re-read the link under the lock: a store relinked to another account meanwhile gets its own
    // row written, but no remainder or duplicate work for an account whose lock isn't held.
    const [relinked] = linked ? await liveLink(t, shopDomain) : [];
    const accountId = linked && relinked && relinked.accountId === linked.accountId ? linked.accountId : null;
    const [row] = await t.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain)).for("update");
    // Uninstalled or broken meanwhile, or a newer answer was stored: keep it, and nothing follows.
    if (!row || !BILLING_CHECKED_STATES.includes(row.status)) return null;
    if (row.billingCheckedAt && row.billingCheckedAt.getTime() >= now.getTime()) return null;

    const cancelId = row.billingCancelRequestedId;
    // Cancel plan was asked for after this read was prepared, so it didn't ask about that charge:
    // storing "none" here would lose the paid time. The next read settles it.
    if (!read.charge && cancelId !== null && cancelId === row.billingSubscriptionId && cancelId !== install.cancelId) return null;
    const subject = cancelId !== null && cancelId === install.cancelId ? read.subject : undefined;
    // An interrupted Cancel plan went through: the paid time it didn't write.
    const cancelWentThrough = subject !== undefined && cancelId === row.billingSubscriptionId && subject.status === "CANCELLED" && subject.activeId === null && accountId !== null;
    const clearCancel = cancelWentThrough || (subject !== undefined && subject.activeId !== null && subject.activeId !== cancelId);

    let charge: ShopifyCharge | null = read.charge;
    // The id stays stored while the charge isn't active, so a frozen charge that resumes (the only
    // kind that comes back) is the same charge, not a new one: it clears no paid time.
    const newlyActive = charge !== null && charge.id !== row.billingSubscriptionId;
    const pendingId = row.billingPendingSubscriptionId;
    // Only the pending id this read is about (or the one that became active) may be cleared: a
    // newer one written meanwhile by createShopifyCharge is kept.
    const pendingIsThis = pendingId !== null && (pendingId === install.pendingId || pendingId === charge?.id);
    const pendingAged = row.billingPendingCreatedAt !== null && now.getTime() - row.billingPendingCreatedAt.getTime() >= SHOPIFY_PENDING_HOLD_MS;
    const clearPending = pendingIsThis && (newlyActive || pendingGone || pendingAged);
    const effectiveBefore = await effectiveRank(t, row, accountId, now);
    let duplicate: Duplicate | null = null;
    let remaindersCleared = false;
    // Read whatever the link says: when a charge is billed depends on the store alone.
    const { billsFrom, left } = charge && newlyActive ? await replacement(t, row, charge, now) : { billsFrom: row.billingBillsFrom, left: null };

    if (cancelWentThrough && accountId) {
      const kept = remainderFromStored(row, now);
      if (kept) await grantRemainder(t, { accountId, shopDomain, shopName: row.shopName, ...kept }, now);
    }

    if (charge && accountId && (newlyActive || row.billingStatus !== "active")) {
      // The account's billing store as it stood before this write (this store's old charge included).
      // A charge HUI itself created here under this lock (the pending id) is never a duplicate.
      const billing = await accountBillingStore(t, accountId, { test: charge.test }, now);
      if (billing && billing.shopDomain !== shopDomain && pendingId !== charge.id) {
        duplicate = { accountId, billingShop: billing.shopDomain, subscriptionId: charge.id, alertMarker: await claimDuplicateAlert(t, charge.id, now) };
        charge = null;
      } else if (newlyActive) {
        // A test charge replaces no paid time, nor does one Shopify bills later.
        if (!charge.test && !billsFrom) {
          remaindersCleared = await clearRemaindersBelow(t, accountId, charge);
          remaindersCleared = (await clearSupersededRemainder(t, accountId, shopDomain, charge)) || remaindersCleared;
        }
        if (left) await grantRemainder(t, { accountId, shopDomain, shopName: row.shopName, ...left }, now);
      }
    }

    const status = charge ? "active" : "none";
    const next = {
      billingStatus: status,
      billingPlan: charge?.plan ?? null,
      billingInterval: charge?.interval ?? null,
      billingPeriodEnd: charge?.periodEnd ?? null,
      billingSubscriptionId: charge?.id ?? (cancelWentThrough ? null : row.billingSubscriptionId),
      billingTest: charge?.test ?? false,
      // Like the id, it stays while the charge isn't active.
      billingBillsFrom: charge ? billsFrom : cancelWentThrough ? null : row.billingBillsFrom,
      billingDuplicateId: duplicate?.subscriptionId ?? null,
    } as const;
    const billedSince = charge !== null && !newlyActive && row.billingBillsFrom !== null && !billsLater(row, now) && (row.billingCheckedAt === null || billsLater(row, row.billingCheckedAt));
    await tx
      .update(shopifyInstallations)
      .set({ ...next, ...(clearPending ? { billingPendingSubscriptionId: null, billingPendingCreatedAt: null } : {}), ...(clearCancel ? { billingCancelRequestedId: null } : {}), billingCheckedAt: now, updatedAt: now })
      .where(and(eq(shopifyInstallations.shopDomain, shopDomain), inArray(shopifyInstallations.status, BILLING_CHECKED_STATES)));
    const effectiveAfter = await effectiveRank(t, { ...row, ...next }, accountId, now);
    return {
      status,
      unknownCharge: charge !== null && !charge.known,
      duplicate,
      changed: row.billingStatus !== status || row.billingTest !== next.billingTest || effectiveBefore !== effectiveAfter || remaindersCleared || billedSince,
    } as const;
  });
  if (outcome === null) return read.charge ? "active" : "none";
  if (outcome.unknownCharge) console.warn(`shopify charge not recognised ${shopDomain}`);
  if (outcome.duplicate) await settleDuplicate(db, shopDomain, outcome.duplicate, now, opts);
  if (outcome.changed) await afterBillingChange(db, shopDomain, now, opts.startAudit);
  return outcome.status;
}

/** The account the store is live-linked to (at most one row). */
function liveLink(t: Db, shopDomain: string) {
  return t
    .select({ accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, shopDomain), liveShopifyLink()))
    .limit(1);
}

/**
 * What a newly active charge did to the stored one. `billsFrom`: when Shopify first bills the new
 * charge, if it waits for the stored one to run out; null when it is billed now. `left`: the paid
 * time the stored charge leaves.
 *
 * Shopify fixes how a charge replaces another when its page is made (`shopify_created_charges`), but
 * applies it to whatever charge is active at the approval, which another page may have changed
 * since. So the recorded behavior is applied to the stored charge, the one really replaced
 * (`shopifyDefers`); for a page approved against the charge it was made for, that is what HUI meant.
 * With no record, Shopify is taken to wait: a tier is then never given before it is billed.
 *
 * - Waits: the stored charge keeps its tier and interval to the end of the cycle that was paid for,
 *   and the new one is billed from then. That end is the stored one, rolled forward when HUI last read
 *   it before a renewal (`rolledCycleEnd`), never the new charge's own period end, which Shopify counts
 *   from the approval (R24). A stored charge that wasn't billed yet itself leaves nothing.
 * - At once: an annual charge leaves nothing (Shopify takes its unused value off the new one, or
 *   credits it), nor does one on the new charge's tier or below. A higher 30-day one keeps its cycle:
 *   Shopify's documentation promises no credit for it.
 *
 * A test charge is never billed: it waits for nothing and leaves nothing (R21).
 */
async function replacement(
  t: Db,
  row: typeof shopifyInstallations.$inferSelect,
  charge: ShopifyCharge,
  now: Date,
): Promise<{ billsFrom: Date | null; left: ReturnType<typeof remainderFromStored> }> {
  if (row.billingStatus !== "active" || charge.test) return { billsFrom: null, left: null };
  const stored = { plan: storedShopifyTier(row.billingPlan), interval: row.billingInterval };
  const [created] = await t
    .select({ behavior: shopifyCreatedCharges.replacementBehavior })
    .from(shopifyCreatedCharges)
    .where(and(eq(shopifyCreatedCharges.id, charge.id), eq(shopifyCreatedCharges.shopDomain, row.shopDomain)));
  const end = rolledCycleEnd(row.billingPeriodEnd, row.billingInterval, now);
  const left = remainderFromStored({ ...row, billingPeriodEnd: end }, now);
  if (!created || shopifyDefers(created.behavior, stored, charge)) {
    // Behind a charge that was still waiting itself, never before that one would have been billed.
    const waited = billsLater(row, now) ? row.billingBillsFrom : null;
    return { billsFrom: waited && (!end || waited > end) ? waited : end, left };
  }
  return { billsFrom: null, left: stored.interval !== "year" && PLAN_RANK[stored.plan] > PLAN_RANK[charge.plan] ? left : null };
}

/** The store's effective tier rank: its active charge once Shopify bills it, or its own unexpired remainder for the account if higher; 0 for none. */
async function effectiveRank(
  t: Db,
  row: { shopDomain: string; billingStatus: string; billingPlan: string | null; billingBillsFrom: Date | null },
  accountId: string | null,
  now: Date,
): Promise<number> {
  let rank = row.billingStatus === "active" && !billsLater(row, now) ? PLAN_RANK[storedShopifyTier(row.billingPlan)] : 0;
  if (accountId) {
    const kept = await t
      .select({ plan: shopifyPlanRemainders.plan })
      .from(shopifyPlanRemainders)
      .where(and(eq(shopifyPlanRemainders.accountId, accountId), eq(shopifyPlanRemainders.shopDomain, row.shopDomain), gt(shopifyPlanRemainders.endsAt, now)));
    for (const r of kept) rank = Math.max(rank, PLAN_RANK[storedShopifyTier(r.plan)]);
  }
  return rank;
}

/** Claims the once-only alert marker for a duplicate charge (in the caller's transaction); null when already claimed. */
async function claimDuplicateAlert(t: Db, subscriptionId: string, now: Date): Promise<string | null> {
  const marker = `hui_alert:shopify_duplicate_charge:${subscriptionId}`;
  const [claimed] = await t
    .insert(stripeEvents)
    .values({ id: marker, type: "hui.alert.shopify_duplicate_charge", receivedAt: now })
    .onConflictDoNothing()
    .returning({ id: stripeEvents.id });
  return claimed ? marker : null;
}

/**
 * After a duplicate charge was stored as none: cancels it with a prorated credit and, when this
 * read claimed the alert, tells the operator once. Best effort: a failed cancel is logged and tried
 * again at the next read (the charge is still newly active then) or before the store's tokens go
 * (`billingDuplicateId`, cleared once the cancel is accepted); a failed alert releases its
 * marker so the next read sends it.
 */
async function settleDuplicate(db: Db, shopDomain: string, d: Duplicate, now: Date, opts: RefreshOpts): Promise<void> {
  try {
    await cancelShopifyChargeById(db, shopDomain, d.subscriptionId, { prorate: true }, { fetch: opts.fetch, now });
    await db
      .update(shopifyInstallations)
      .set({ billingDuplicateId: null })
      .where(and(eq(shopifyInstallations.shopDomain, shopDomain), eq(shopifyInstallations.billingDuplicateId, d.subscriptionId)));
  } catch (err) {
    console.error(`shopify duplicate charge cancel failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
  }
  if (!d.alertMarker) return;
  console.warn(`shopify duplicate charge cancelled ${shopDomain}; operator alerted`);
  try {
    await (opts.sendEmail ?? defaultSendEmail)(shopifyDuplicateChargeAlertEmail({ accountId: d.accountId, billingShop: d.billingShop, cancelledShop: shopDomain }));
  } catch (err) {
    console.error(`shopify duplicate charge alert failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
    await db.delete(stripeEvents).where(eq(stripeEvents.id, d.alertMarker)).catch(() => undefined);
  }
}

/**
 * The store's plan changed (status or tier): re-apply the account's site limit, and when the
 * account now has paid access, start the first audit of every site of it that never had one.
 */
async function afterBillingChange(db: Db, shopDomain: string, now: Date, startAudit: StartAudit | undefined): Promise<void> {
  const [linked] = await db
    .select({ siteId: connections.siteId, accountId: sites.accountId })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(connections.shopDomain, shopDomain), liveShopifyLink()));
  if (!linked) return;
  await enforceSiteLimitLogged(db, linked.accountId);
  await startFirstAuditsIfPaid(db, linked.accountId, now, startAudit);
}

/**
 * When the account has paid access (Stripe, Shopify or beta), starts the first audit of each site the
 * plan covers (`getSiteEntitlementById`) that never had a page-reading run (`startFirstAuditOnce` skips paused and audited sites).
 * Covers a store linked before its plan was chosen, and a store linked to an already-paying account.
 */
async function startFirstAuditsIfPaid(db: Db, accountId: string, now: Date, startAudit: StartAudit | undefined): Promise<void> {
  const owned = await db.select({ id: sites.id }).from(sites).where(eq(sites.accountId, accountId)).orderBy(asc(sites.createdAt), asc(sites.id));
  for (const site of owned) {
    if (hasPaidAccess(await getSiteEntitlementById(db, accountId, site.id))) await startFirstAuditOnce(db, site.id, accountId, now, startAudit);
  }
}

async function enforceSiteLimitLogged(db: Db, accountId: string): Promise<void> {
  try {
    await enforceSiteLimit(db, accountId);
  } catch (err) {
    console.error(`shopify site limit failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}

/**
 * An audit or daily run of the site that read (or may yet read) its pages: any such run except one
 * whose report or readout says the storefront was locked (STOREFRONT_LOCKED_MESSAGE). A queued or
 * running audit has no report yet, so it counts.
 */
const pageReadingRun = (siteId: string) => sql`exists (
  select 1 from ${runs} r
  where r.site_id = ${siteId} and r.type in ('audit', 'daily')
    and not exists (select 1 from ${auditReports} ar where ar.run_id = r.id and ar.not_measured @> ${JSON.stringify([{ reason: STOREFRONT_LOCKED_MESSAGE }])}::jsonb)
    and not exists (select 1 from ${dailyReadouts} dr where dr.run_id = r.id and dr.data -> 'notMeasured' @> ${JSON.stringify([{ reason: STOREFRONT_LOCKED_MESSAGE }])}::jsonb)
)`;

/**
 * The site's first audit (the one "Add a site" starts), only when the site never had a run that
 * read its pages (runs that met a locked storefront don't count, so saving the storefront password
 * can start it again) and isn't paused; checked under the same per-account lock "Add a site"
 * takes, so it happens once.
 */
export async function startFirstAuditOnce(db: Db, siteId: string, accountId: string, now: Date, startAudit: StartAudit | undefined): Promise<void> {
  const day = utcDay(now);
  const cap = startAudit?.dailyTokenCap ?? 0;
  const queued = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${siteLockKey(accountId)}))`);
    const t = tx as unknown as Db;
    const [site] = await t.select({ pausedAt: sites.pausedAt, read: pageReadingRun(siteId).mapWith(Boolean) }).from(sites).where(eq(sites.id, siteId));
    if (!site || site.pausedAt !== null || site.read) return null;
    return queueFirstAudit(t, siteId, day, cap);
  });
  if (!queued || !startAudit) return;
  await handOffFirstAudit(db, queued, day, startAudit.enqueue);
}

/**
 * After a site's Shopify link changed (linked, unlinked, or the app removed), once that change is
 * committed: re-applies the owner's site limit (every site counts, so a linked store over the
 * limit is paused). Only when a link was `added` and the account has paid access (a store can
 * choose its plan before it is linked; a store can join an already-paying account, Stripe or
 * Shopify) does it start the first audit of every unpaused site of the account that never had one;
 * an unlink or an uninstall starts nothing. Best-effort: never throws; logs the error's name only.
 */
export async function afterShopifyLinkChange(
  db: Db,
  siteId: string,
  opts: { now?: Date; startAudit?: StartAudit; added?: boolean } = {},
): Promise<void> {
  try {
    const [row] = await db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId));
    if (!row) return;
    await enforceSiteLimitLogged(db, row.accountId);
    if (opts.added) await startFirstAuditsIfPaid(db, row.accountId, opts.now ?? new Date(), opts.startAudit);
  } catch (err) {
    console.error(`shopify link follow-up failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}

/**
 * Wall time one sweep may spend starting checks (each can take the 20 s timeout): the prune task
 * that runs it has 900 s in all, and the sweep runs last.
 */
export const SHOPIFY_BILLING_SWEEP_BUDGET_MS = 5 * 60_000;

/** Spent by `refreshEndedShopifyBilling` at most: it runs before the hour's daily runs are handed out. */
export const SHOPIFY_BILLING_ENDED_BUDGET_MS = 60_000;
/** How many stores one hourly pass re-reads. */
export const SHOPIFY_BILLING_ENDED_LIMIT = 50;

type SweepOpts = { budgetMs?: number; clock?: () => number };

/**
 * The daily sweep: re-checks `active` installations whose answer is older than
 * `SHOPIFY_BILLING_STALE_MS`, at most `SHOPIFY_BILLING_SWEEP_LIMIT` per run (see `sweepStores`).
 */
export async function refreshStaleShopifyBilling(db: Db, now: Date, fetch?: FetchLike, opts: SweepOpts = {}): Promise<{ checked: number; failed: number }> {
  const cutoff = new Date(now.getTime() - SHOPIFY_BILLING_STALE_MS);
  const due = or(isNull(shopifyInstallations.billingCheckedAt), lt(shopifyInstallations.billingCheckedAt, cutoff))!;
  return sweepStores(db, now, due, { fetch, limit: SHOPIFY_BILLING_SWEEP_LIMIT, maxAgeMs: SHOPIFY_BILLING_STALE_MS, budgetMs: SHOPIFY_BILLING_SWEEP_BUDGET_MS, ...opts });
}

/**
 * The hourly pass: re-reads stores whose stored charge is active but whose stored cycle end has
 * passed (Shopify renewed it, or it is over), so a cancel, an uninstall or a downgrade soon after a
 * renewal keeps the new cycle's paid time. Not while the store has an unexpired remainder: its charge
 * then waits for that to end, and its own period end (counted from the approval) says nothing. Nor
 * while Shopify hasn't billed the charge yet.
 */
export async function refreshEndedShopifyBilling(db: Db, now: Date, fetch?: FetchLike, opts: SweepOpts = {}): Promise<{ checked: number; failed: number }> {
  const due = and(eq(shopifyInstallations.billingStatus, "active"), lte(shopifyInstallations.billingPeriodEnd, now), or(isNull(shopifyInstallations.billingBillsFrom), lte(shopifyInstallations.billingBillsFrom, now)), notExists(
    db.select({ id: shopifyPlanRemainders.id }).from(shopifyPlanRemainders).where(and(eq(shopifyPlanRemainders.shopDomain, shopifyInstallations.shopDomain), gt(shopifyPlanRemainders.endsAt, now))),
  ))!;
  return sweepStores(db, now, due, { fetch, limit: SHOPIFY_BILLING_ENDED_LIMIT, maxAgeMs: 0, budgetMs: SHOPIFY_BILLING_ENDED_BUDGET_MS, ...opts });
}

/**
 * Re-reads the charge of each `active` installation that is `due` and wasn't attempted within
 * `SHOPIFY_BILLING_MIN_GAP_MS`, at most `limit`, and starts no new check once `budgetMs` of wall
 * time is spent. The least recently attempted go first (never attempted first), so stores that keep
 * failing take their turn behind the ones a run didn't reach. Each store is asked at most once per
 * run; a failed check is counted and the rest go on.
 */
async function sweepStores(
  db: Db,
  now: Date,
  due: SQL,
  opts: { fetch?: FetchLike; limit: number; maxAgeMs: number; budgetMs: number; clock?: () => number },
): Promise<{ checked: number; failed: number }> {
  if (!shopifyApp()) return { checked: 0, failed: 0 };
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const stores = await db
    .select({ shopDomain: shopifyInstallations.shopDomain })
    .from(shopifyInstallations)
    .where(
      and(
        inArray(shopifyInstallations.status, BILLING_CHECKED_STATES),
        due,
        // A store attempted within the min gap (by another caller) waits for the next run.
        or(isNull(shopifyInstallations.billingAttemptedAt), lt(shopifyInstallations.billingAttemptedAt, new Date(now.getTime() - SHOPIFY_BILLING_MIN_GAP_MS))),
      ),
    )
    .orderBy(
      sql`${shopifyInstallations.billingAttemptedAt} asc nulls first`,
      sql`${shopifyInstallations.billingCheckedAt} asc nulls first`,
      asc(shopifyInstallations.shopDomain),
    )
    .limit(opts.limit);
  let checked = 0;
  let failed = 0;
  for (const { shopDomain } of stores) {
    if (clock() - started >= opts.budgetMs) break;
    try {
      const result = await refreshShopifyBilling(db, shopDomain, { fetch: opts.fetch, now, maxAgeMs: opts.maxAgeMs });
      if (result === "unknown") failed += 1;
      else checked += 1;
    } catch (err) {
      failed += 1;
      console.error(`shopify billing sweep failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
    }
  }
  return { checked, failed };
}
