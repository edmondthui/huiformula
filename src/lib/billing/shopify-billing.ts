/**
 * Billing for stores that pay for HUI through Shopify (Shopify App Pricing).
 *
 * Whether a store pays is what the Partner API's `activeSubscription(appId:, shopId:)` last said,
 * stored on the installation (`billingStatus`, `billingPlan` as a tier, `billingInterval`,
 * `billingPeriodEnd`, `billingCheckedAt`). Nothing else
 * grants it: not a URL parameter, not a webhook payload. A Partner API failure never changes the
 * stored answer; an error is never read as "no subscription".
 *
 * The Partner API token is a server secret: it is sent only in the request header to
 * `partners.shopify.com`, and never appears in a thrown message or a log (logs carry the error's
 * name and the shop domain only).
 */
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { readBody } from "@/lib/crawl/read-body";
import { SHOPIFY_API_VERSION, SHOPIFY_TIMEOUT_MS } from "@/lib/connectors/shopify-client";
import { CONNECTOR_USER_AGENT } from "@/lib/connectors/wp-client";
import type { Db } from "@/lib/db/client";
import { auditReports, connections, dailyReadouts, runs, shopifyInstallations, sites } from "@/lib/db/schema";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { getAccountEntitlementById, hasPaidAccess } from "./entitlement";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { enforceSiteLimit, siteLockKey } from "./site-limit";
import { handOffFirstAudit, queueFirstAudit } from "@/lib/dashboard/add-site";
import { utcDay } from "@/lib/free-audit/spend";
import { PLAN_RANK, tierOrStarter, type Interval, type PlanId } from "./plans";
import { storedShopifyTier } from "./shopify-account-plan";

export { SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";

/** A stored answer older than this is re-checked by the daily sweep. */
export const SHOPIFY_BILLING_STALE_MS = 6 * 60 * 60_000;
/** Never ask the Partner API about one store more often than this. */
export const SHOPIFY_BILLING_MIN_GAP_MS = 30_000;
/** Settings re-checks a linked store whose stored answer is "none" this often: a plan chosen a moment ago shows within a minute. */
export const SHOPIFY_BILLING_UNPAID_RECHECK_MS = 60_000;
/** Installation states whose plan is still checked: the Partner API needs no store token, so a store in `error` is asked too. */
const BILLING_CHECKED_STATES: ("active" | "error" | "uninstalled")[] = ["active", "error"];
/** How many stores one sweep checks (the Partner API allows 4 requests a second per client). */
export const SHOPIFY_BILLING_SWEEP_LIMIT = 200;

const PARTNER_HOST = "partners.shopify.com";
const MAX_BYTES = 1_000_000;

const ACTIVE_SUBSCRIPTION = `query HuiActiveSubscription($appId: ID!, $shopId: ID!) {
  activeSubscription(appId: $appId, shopId: $shopId) { trialEndsAt cancelAtEndOfCycle billingPeriod currentBillingCycle { endTime } items { handle } }
}`;

/** Every thrown message is fixed copy: nothing of a reply or a network error (which could carry the token) is kept. */
export class ShopifyBillingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyBillingError";
  }
}

export type ShopifyPartnerConfig = { orgId: string; appId: string; appHandle: string; token: string };

/** The Partner API settings from the environment; null when any is unset. */
export function shopifyPartner(): ShopifyPartnerConfig | null {
  const orgId = process.env.SHOPIFY_PARTNER_ORG_ID?.trim();
  const appId = process.env.SHOPIFY_PARTNER_APP_ID?.trim();
  const appHandle = process.env.SHOPIFY_APP_HANDLE?.trim();
  const token = process.env.SHOPIFY_PARTNER_API_TOKEN?.trim();
  if (!orgId || !appId || !appHandle || !token) return null;
  return { orgId, appId, appHandle, token };
}

export { planSelectionUrl, shopifyPlanPageUrl } from "./shopify-plan-url";

export interface ShopifyPlan {
  planHandle: string;
  trialEndsAt: Date | null;
  cancelAtEndOfCycle: boolean;
  /** From `billingPeriod` (`AppPricingInterval`); null for a value HUI doesn't know. */
  interval: Interval | null;
  /** `currentBillingCycle.endTime`; null when there is no current cycle or it isn't a date. */
  periodEnd: Date | null;
}

/** `AppPricingInterval` values to HUI intervals. */
const SHOPIFY_INTERVALS: Record<string, Interval> = { EVERY_30_DAYS: "month", ANNUAL: "year" };

function dateOrNull(v: unknown): Date | null {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A numeric id or a `gid://shopify/<type>/<n>` gid, as a gid; null for anything else. */
function gidOf(type: "App" | "Shop", id: string): string | null {
  if (/^\d+$/.test(id)) return `gid://shopify/${type}/${id}`;
  return new RegExp(`^gid://shopify/${type}/\\d+$`).test(id) ? id : null;
}

/**
 * The store's active HUI subscription from the Partner API (`activeSubscription`); null when
 * Shopify says it has none. Any HTTP error, GraphQL error, redirect or unreadable reply throws a
 * `ShopifyBillingError` with fixed copy.
 */
export async function fetchActiveSubscription(
  shopGid: string,
  cfg: ShopifyPartnerConfig,
  fetch: FetchLike = safeFetch,
): Promise<ShopifyPlan | null> {
  const appId = gidOf("App", cfg.appId);
  const shopId = gidOf("Shop", shopGid);
  if (!/^\d+$/.test(cfg.orgId) || !appId || !shopId) throw new ShopifyBillingError("The Partner API settings or the store id are not valid.");
  const endpoint = `https://${PARTNER_HOST}/${cfg.orgId}/api/${SHOPIFY_API_VERSION}/graphql.json`;

  let status: number;
  let text: string;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SHOPIFY_TIMEOUT_MS),
      headers: {
        "X-Shopify-Access-Token": cfg.token,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": CONNECTOR_USER_AGENT,
      },
      body: JSON.stringify({ query: ACTIVE_SUBSCRIPTION, variables: { appId, shopId } }),
    });
    status = res.status;
    if (status < 200 || status >= 300) {
      await res.body?.cancel().catch(() => undefined);
      throw new ShopifyBillingError(`The Partner API answered HTTP ${status}.`);
    }
    const body = await readBody(res, MAX_BYTES);
    if (body.truncated) throw new ShopifyBillingError("The Partner API reply was too large.");
    text = body.text;
  } catch (err) {
    if (err instanceof ShopifyBillingError) throw err;
    throw new ShopifyBillingError("The Partner API could not be reached.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ShopifyBillingError("The Partner API reply was not readable.");
  }
  if (!isRecord(parsed)) throw new ShopifyBillingError("The Partner API reply was not readable.");
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) throw new ShopifyBillingError("The Partner API refused the billing query.");
  const data = parsed.data;
  if (!isRecord(data) || !("activeSubscription" in data)) throw new ShopifyBillingError("The Partner API reply had no subscription field.");
  const sub = data.activeSubscription;
  if (sub === null) return null;
  if (!isRecord(sub)) throw new ShopifyBillingError("The Partner API reply was not readable.");
  const items = Array.isArray(sub.items) ? sub.items : [];
  const handle = items.map((i) => (isRecord(i) && typeof i.handle === "string" ? i.handle.trim() : "")).find((h) => h !== "") ?? "";
  const period = typeof sub.billingPeriod === "string" && Object.hasOwn(SHOPIFY_INTERVALS, sub.billingPeriod) ? SHOPIFY_INTERVALS[sub.billingPeriod] : null;
  return {
    planHandle: handle,
    trialEndsAt: dateOrNull(sub.trialEndsAt),
    cancelAtEndOfCycle: sub.cancelAtEndOfCycle === true,
    interval: period,
    periodEnd: isRecord(sub.currentBillingCycle) ? dateOrNull(sub.currentBillingCycle.endTime) : null,
  };
}

/**
 * Interim, until the Admin API is the source (plan 11b Task 7): the Partner API's item handle read
 * as a tier (`starter`, `pro`, `agency`, any case, one trailing `-monthly`/`-annual`/`-yearly`
 * ignored); anything else is Starter and not known.
 */
function tierOfPartnerHandle(handle: string): { plan: PlanId; known: boolean } {
  const key = handle.trim().toLowerCase().replace(/-(monthly|annual|yearly)$/, "");
  return { plan: tierOrStarter(key), known: Object.hasOwn(PLAN_RANK, key) };
}

export type StartAudit = { dailyTokenCap: number; enqueue: (runId: string) => Promise<void> };

/**
 * Asks the Partner API whether the store pays for HUI now and stores the answer.
 *
 * - no `active` or `error` installation, no store id, or the Partner API not configured → `"unknown"`,
 *   nothing written (the Partner API needs no store token, so a store in `error` is still checked);
 * - checked less than `maxAgeMs` ago (default and minimum `SHOPIFY_BILLING_MIN_GAP_MS`) → the stored answer, no request;
 * - a check of this store was already attempted (successful or not) less than
 *   `SHOPIFY_BILLING_MIN_GAP_MS` ago, whatever the caller's `maxAgeMs` → the stored answer, no request
 *   (`planChanged`, Shopify's signed plan-change webhook only: neither gap applies). The attempt is claimed with one conditional update of
 *   `billingAttemptedAt` before the request, so concurrent callers make one request between them,
 *   and a failing Partner API is asked at most once per gap per store;
 * - the request fails → `"unknown"`, the stored answer untouched, the error's name logged with the shop;
 * - else the answer is written (an older answer never overwrites a newer one): status, handle,
 *   interval and cycle end (cleared when the answer is none). When the
 *   status or the tier (`tierOfPartnerHandle`) changed, `enforceSiteLimit` runs for the account
 *   of the store's linked site; when the store's plan is active and that site never had a run, its
 *   first audit is created (the same audit "Add a site" starts) and handed off with `startAudit`,
 *   or left queued for the hourly release. A change of interval alone is written and nothing
 *   follows. An active handle HUI doesn't know is stored as Starter and logged (shop only, never
 *   the handle).
 */
export async function refreshShopifyBilling(
  db: Db,
  shopDomain: string,
  opts: { fetch?: FetchLike; now?: Date; maxAgeMs?: number; startAudit?: StartAudit; planChanged?: boolean } = {},
): Promise<"active" | "none" | "unknown"> {
  const now = opts.now ?? new Date();
  // Shopify's signed `app_subscriptions/update` says the plan just changed: ask whatever the last
  // check or attempt (Shopify bounds how often it sends these; nothing a browser can trigger).
  const gapMs = opts.planChanged ? 0 : SHOPIFY_BILLING_MIN_GAP_MS;
  const [install] = await db
    .select({ status: shopifyInstallations.status, shopGid: shopifyInstallations.shopGid, billingStatus: shopifyInstallations.billingStatus, billingCheckedAt: shopifyInstallations.billingCheckedAt })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shopDomain));
  const cfg = shopifyPartner();
  if (!install || !BILLING_CHECKED_STATES.includes(install.status) || !install.shopGid || !cfg) return "unknown";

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

  let plan: ShopifyPlan | null;
  try {
    plan = await fetchActiveSubscription(install.shopGid, cfg, opts.fetch);
  } catch (err) {
    console.error(`shopify billing check failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
    return "unknown";
  }
  const status = plan ? "active" : "none";

  const changed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        status: shopifyInstallations.status,
        billingStatus: shopifyInstallations.billingStatus,
        billingPlan: shopifyInstallations.billingPlan,
        billingCheckedAt: shopifyInstallations.billingCheckedAt,
      })
      .from(shopifyInstallations)
      .where(eq(shopifyInstallations.shopDomain, shopDomain))
      .for("update");
    // Uninstalled (or gone) meanwhile, or a newer answer was stored: keep it, and nothing follows.
    if (!row || !BILLING_CHECKED_STATES.includes(row.status)) return null;
    if (row.billingCheckedAt && row.billingCheckedAt.getTime() >= now.getTime()) return null;
    const billingPlan = plan ? tierOfPartnerHandle(plan.planHandle).plan : null;
    await tx
      .update(shopifyInstallations)
      .set({
        billingStatus: status,
        billingPlan,
        billingInterval: plan?.interval ?? null,
        billingPeriodEnd: plan?.periodEnd ?? null,
        billingCheckedAt: now,
        updatedAt: now,
      })
      .where(and(eq(shopifyInstallations.shopDomain, shopDomain), inArray(shopifyInstallations.status, BILLING_CHECKED_STATES)));
    return row.billingStatus !== status || storedShopifyTier(row.billingPlan) !== storedShopifyTier(billingPlan);
  });
  if (changed === null) return status;
  if (plan && !tierOfPartnerHandle(plan.planHandle).known) console.warn(`shopify plan handle not recognised ${shopDomain}`);
  if (changed) await afterBillingChange(db, shopDomain, now, opts.startAudit);
  return status;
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
 * When the account has paid access (Stripe, Shopify or beta), starts the first audit of each of its
 * sites that never had a page-reading run (`startFirstAuditOnce` skips paused and audited sites).
 * Covers a store linked before its plan was chosen, and a store linked to an already-paying account.
 */
async function startFirstAuditsIfPaid(db: Db, accountId: string, now: Date, startAudit: StartAudit | undefined): Promise<void> {
  if (!hasPaidAccess(await getAccountEntitlementById(db, accountId))) return;
  const owned = await db.select({ id: sites.id }).from(sites).where(eq(sites.accountId, accountId)).orderBy(asc(sites.createdAt), asc(sites.id));
  for (const site of owned) await startFirstAuditOnce(db, site.id, accountId, now, startAudit);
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
 * committed: re-applies the owner's site limit, and when the account now has paid access (a store
 * can choose its plan before it is linked; a second store can join an already-paying account),
 * starts the first audit of every site of the account that never had one. Best-effort: never
 * throws; logs the error's name only.
 */
export async function afterShopifyLinkChange(db: Db, siteId: string, opts: { now?: Date; startAudit?: StartAudit } = {}): Promise<void> {
  try {
    const [row] = await db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId));
    if (!row) return;
    await enforceSiteLimitLogged(db, row.accountId);
    await startFirstAuditsIfPaid(db, row.accountId, opts.now ?? new Date(), opts.startAudit);
  } catch (err) {
    console.error(`shopify link follow-up failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}

/**
 * Wall time one sweep may spend starting checks (each can take the 20 s timeout): the prune task
 * that runs it has 900 s in all, and the sweep runs last.
 */
export const SHOPIFY_BILLING_SWEEP_BUDGET_MS = 5 * 60_000;

/**
 * The daily sweep: re-checks `active` and `error` installations whose answer is older than
 * `SHOPIFY_BILLING_STALE_MS` and that weren't attempted within `SHOPIFY_BILLING_MIN_GAP_MS`, at
 * most `SHOPIFY_BILLING_SWEEP_LIMIT` per run and no new check once `budgetMs` of wall time is
 * spent. The least recently attempted go first (never attempted first), so stores that keep
 * failing take their turn behind the ones a run didn't reach. Each store is asked at most once per
 * run; a failed check is counted and the rest go on.
 */
export async function refreshStaleShopifyBilling(
  db: Db,
  now: Date,
  fetch?: FetchLike,
  opts: { budgetMs?: number; clock?: () => number } = {},
): Promise<{ checked: number; failed: number }> {
  if (!shopifyPartner()) return { checked: 0, failed: 0 };
  const clock = opts.clock ?? Date.now;
  const budgetMs = opts.budgetMs ?? SHOPIFY_BILLING_SWEEP_BUDGET_MS;
  const started = clock();
  const cutoff = new Date(now.getTime() - SHOPIFY_BILLING_STALE_MS);
  const due = await db
    .select({ shopDomain: shopifyInstallations.shopDomain })
    .from(shopifyInstallations)
    .where(
      and(
        inArray(shopifyInstallations.status, BILLING_CHECKED_STATES),
        or(isNull(shopifyInstallations.billingCheckedAt), lt(shopifyInstallations.billingCheckedAt, cutoff)),
        // A store attempted within the min gap (by another caller) waits for the next run.
        or(isNull(shopifyInstallations.billingAttemptedAt), lt(shopifyInstallations.billingAttemptedAt, new Date(now.getTime() - SHOPIFY_BILLING_MIN_GAP_MS))),
      ),
    )
    .orderBy(
      sql`${shopifyInstallations.billingAttemptedAt} asc nulls first`,
      sql`${shopifyInstallations.billingCheckedAt} asc nulls first`,
      asc(shopifyInstallations.shopDomain),
    )
    .limit(SHOPIFY_BILLING_SWEEP_LIMIT);
  let checked = 0;
  let failed = 0;
  for (const { shopDomain } of due) {
    if (clock() - started >= budgetMs) break;
    try {
      const result = await refreshShopifyBilling(db, shopDomain, { fetch, now, maxAgeMs: SHOPIFY_BILLING_STALE_MS });
      if (result === "unknown") failed += 1;
      else checked += 1;
    } catch (err) {
      failed += 1;
      console.error(`shopify billing sweep failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
    }
  }
  return { checked, failed };
}
