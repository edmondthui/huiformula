/**
 * A store's HUI charge through Shopify's Billing API (spec D12): HUI creates it, reads it and
 * cancels it with the store's own token. Prices come only from `PLANS` (`shopifyChargeFor`).
 *
 * Nothing here grants a plan: a created charge waits for the merchant's approval on Shopify's
 * page, and the stored state follows a later Admin API read (`refreshShopifyBilling`). A change of plan only
 * records the new subscription's id as pending.
 *
 * Every thrown message is fixed copy. Logs carry the error's name and the shop domain only: never
 * a token, a subscription id or a `confirmationUrl` (it carries a signature).
 */
import { and, count, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { connections, shopifyCreatedCharges, shopifyInstallations, sites } from "@/lib/db/schema";
import { isShopDomain } from "@/lib/connectors/shopify-oauth";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { shopifyStoreClient } from "@/lib/connectors/shopify-tokens";
import type { ShopifyClient } from "@/lib/connectors/shopify-client";
import { PLAN_RANK, PLANS, planFromShopifyCharge, shopifyChargeFor, shopifyPlanLockedMessage, shopifyPlanMove, type Interval, type PlanId, type ShopifyReplacementBehavior } from "./plans";
import { accountBillingStore, shopifyPayingStores, storePlanState } from "./shopify-account-plan";

export type ShopifyChargeErrorCode = "not_linked" | "not_installed" | "other_store_billed" | "confirm_pause_required" | "refused" | "unavailable";

const MESSAGES: Record<ShopifyChargeErrorCode, string> = {
  not_linked: "This Shopify store isn't connected to one of your sites.",
  not_installed: "HUI isn't installed in this Shopify store. Install it again to choose a plan.",
  other_store_billed: "Your plan is already billed through another Shopify store. Change it there.",
  confirm_pause_required: `Agency through Shopify covers ${PLANS.agency.includedSites} sites. Confirm which sites will pause to go on.`,
  refused: "Shopify didn't accept this plan change.",
  unavailable: "Shopify isn't available right now. Try again in a minute.",
};

const formatDay = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Choosing the plan and interval the store already pays for. */
export const SHOPIFY_CURRENT_PLAN_MESSAGE = "This is already your plan.";

/** A change the merchant hasn't approved can't be withdrawn (Shopify refuses); it bills nothing and expires. */
const UNAPPROVED_EXPIRES = "The change you didn't approve expires on its own.";

/** Choosing the current plan while a change is waiting for approval. */
export const shopifyPlanKeptMessage = (plan: PlanId) => `Your plan stays ${PLANS[plan].name}. ${UNAPPROVED_EXPIRES}`;

/** Choosing the lower plan a waiting downgrade already moves to, on `date`. */
export const shopifyChangeScheduledMessage = (plan: PlanId, date: Date) =>
  `Your change to ${PLANS[plan].name} is already scheduled for ${formatDay(date)}.`;

/** Another store of the account has a first charge waiting for the merchant's approval. */
export const shopifyPendingElsewhereMessage = (store: string) =>
  `A plan was started in ${store} and is waiting for approval there. Approve it in that store, or wait up to two days for it to expire.`;

/**
 * How long a charge HUI created and the merchant hasn't approved holds the account's billing
 * store: Shopify expires an unapproved charge after about two days.
 */
export const SHOPIFY_PENDING_HOLD_MS = 48 * 60 * 60_000;

/** Fixed copy only: nothing of a reply, a URL or a network error is kept. */
export class ShopifyChargeError extends Error {
  readonly code: ShopifyChargeErrorCode;

  constructor(code: ShopifyChargeErrorCode, message: string = MESSAGES[code]) {
    super(message);
    this.name = "ShopifyChargeError";
    this.code = code;
  }
}

export interface ShopifyCharge {
  /** The `AppSubscription` id. Server-side only; never logged. */
  id: string;
  plan: PlanId;
  interval: Interval | null;
  /** False when the tier was read as Starter because neither name nor price matched. */
  known: boolean;
  test: boolean;
  periodEnd: Date | null;
}

/** The D12 read: the app's subscriptions in the store, and whether the store is a development store. */
const APP_SUBSCRIPTIONS = `query HuiAppSubscriptions {
  currentAppInstallation { activeSubscriptions { id name status test currentPeriodEnd lineItems { plan { pricingDetails { __typename ... on AppRecurringPricing { interval price { amount currencyCode } } } } } } }
  shop { plan { partnerDevelopment } }
}`;

/** The same read, plus the status of a charge HUI created and recorded as pending (by id). */
const APP_SUBSCRIPTIONS_AND_PENDING = `query HuiAppSubscriptionsAndPending($pendingId: ID!) {
  currentAppInstallation { activeSubscriptions { id name status test currentPeriodEnd lineItems { plan { pricingDetails { __typename ... on AppRecurringPricing { interval price { amount currencyCode } } } } } } }
  shop { plan { partnerDevelopment } }
  pending: node(id: $pendingId) { __typename ... on AppSubscription { id status } }
}`;

/** The same read, plus the statuses of charges by id, in the order asked (null for one Shopify doesn't know). */
const APP_SUBSCRIPTIONS_AND_STATUS = `query HuiAppSubscriptionsAndStatus($ids: [ID!]!) {
  currentAppInstallation { activeSubscriptions { id name status test currentPeriodEnd lineItems { plan { pricingDetails { __typename ... on AppRecurringPricing { interval price { amount currencyCode } } } } } } }
  shop { plan { partnerDevelopment } }
  nodes(ids: $ids) { __typename ... on AppSubscription { id status } }
}`;

/** The statuses of charges HUI created, by id (null for one Shopify doesn't know), and whether each is a test charge. */
const STATUSES = `query HuiAppSubscriptionStatuses($ids: [ID!]!) {
  nodes(ids: $ids) { __typename ... on AppSubscription { id status test } }
}`;

const SHOP_PLAN = `query HuiShopPlan { shop { plan { partnerDevelopment } } }`;

const CREATE = `mutation HuiAppSubscriptionCreate($name: String!, $lineItems: [AppSubscriptionLineItemInput!]!, $returnUrl: URL!, $test: Boolean, $replacementBehavior: AppSubscriptionReplacementBehavior) {
  appSubscriptionCreate(name: $name, lineItems: $lineItems, returnUrl: $returnUrl, test: $test, replacementBehavior: $replacementBehavior) {
    appSubscription { id status }
    confirmationUrl
    userErrors { field message }
  }
}`;

const CANCEL = `mutation HuiAppSubscriptionCancel($id: ID!, $prorate: Boolean) {
  appSubscriptionCancel(id: $id, prorate: $prorate) {
    appSubscription { id status }
    userErrors { field message }
  }
}`;

/** Shopify statuses of a charge that will never be active (again). Not `FROZEN`: an unpaid charge can resume billing. */
export const SHOPIFY_CHARGE_GONE: ReadonlySet<string> = new Set(["DECLINED", "EXPIRED", "CANCELLED"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A reply that isn't the shape asked for: never read as "no charge". */
class Unexpected extends Error {
  constructor() {
    super("unexpected reply");
    this.name = "ShopifyChargeUnexpected";
  }
}

function logFailure(what: string, err: unknown, shopDomain: string): void {
  console.error(`shopify charge ${what} failed: ${err instanceof Error ? err.name : "unknown error"} ${shopDomain}`);
}

/** Any failure as `unavailable` (logged), a `ShopifyChargeError` as it is. */
function asChargeError(what: string, err: unknown, shopDomain: string): ShopifyChargeError {
  if (err instanceof ShopifyChargeError) return err;
  logFailure(what, err, shopDomain);
  return new ShopifyChargeError("unavailable");
}

function partnerDevelopment(data: unknown): boolean {
  const flag = isObject(data) && isObject(data.shop) && isObject(data.shop.plan) ? data.shop.plan.partnerDevelopment : undefined;
  if (typeof flag !== "boolean") throw new Unexpected();
  return flag;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The recurring price of a subscription's line items; nulls when it has none HUI can read. */
function recurringPrice(lineItems: unknown): { amount: string | null; currencyCode: string | null; interval: string | null } {
  if (Array.isArray(lineItems)) {
    for (const item of lineItems) {
      const d = isObject(item) && isObject(item.plan) ? item.plan.pricingDetails : undefined;
      if (isObject(d) && d.__typename === "AppRecurringPricing") {
        const price = isObject(d.price) ? d.price : {};
        return { amount: str(price.amount), currencyCode: str(price.currencyCode), interval: str(d.interval) };
      }
    }
  }
  return { amount: null, currencyCode: null, interval: null };
}

function parseCharge(sub: Record<string, unknown>): ShopifyCharge {
  const { id, name, test, currentPeriodEnd } = sub;
  if (typeof id !== "string" || !id || typeof test !== "boolean" || (name !== null && typeof name !== "string")) throw new Unexpected();
  let periodEnd: Date | null = null;
  if (currentPeriodEnd !== null && currentPeriodEnd !== undefined) {
    periodEnd = typeof currentPeriodEnd === "string" ? new Date(currentPeriodEnd) : new Date(NaN);
    if (Number.isNaN(periodEnd.getTime())) throw new Unexpected();
  }
  const tier = planFromShopifyCharge({ name: name ?? null, ...recurringPrice(sub.lineItems) });
  return { id, plan: tier.plan, interval: tier.interval, known: tier.known, test, periodEnd };
}

/**
 * The store's HUI charge as Shopify says it is now (one Admin API request): the first subscription
 * whose status is `ACTIVE`, mapped to a tier by `planFromShopifyCharge`. A test charge counts only
 * while Shopify says the store is a development store. With `pendingId` (a charge HUI created and
 * recorded as pending) the same request also asks for that subscription's status: `pendingStatus`
 * is Shopify's status for it (`PENDING`, `DECLINED`, …), or null when Shopify has no such
 * subscription. With `statusOf` (any charge, by id) it asks for that charge's status too: `subject`
 * is Shopify's status for it (null when unknown to Shopify) and the id of whatever charge is active,
 * a test charge included. Throws `ShopifyChargeError("unavailable")` on any HTTP, GraphQL or shape error: a
 * failure is never "no charge".
 */
export async function readShopifyCharge(
  db: Db,
  shopDomain: string,
  deps: { fetch?: FetchLike; now?: Date; pendingId?: string | null; statusOf?: string | null } = {},
): Promise<{
  charge: ShopifyCharge | null;
  developmentStore: boolean;
  pendingStatus?: string | null;
  subject?: { status: string | null; activeId: string | null };
}> {
  try {
    if (!isShopDomain(shopDomain)) throw new ShopifyChargeError("unavailable");
    const client = shopifyStoreClient(db, shopDomain, deps);
    const { statusOf, pendingId } = deps;
    const data = statusOf
      ? await client.query<unknown>(APP_SUBSCRIPTIONS_AND_STATUS, { ids: pendingId ? [statusOf, pendingId] : [statusOf] })
      : pendingId
        ? await client.query<unknown>(APP_SUBSCRIPTIONS_AND_PENDING, { pendingId })
        : await client.query<unknown>(APP_SUBSCRIPTIONS);
    const developmentStore = partnerDevelopment(data);
    const install = isObject(data) ? data.currentAppInstallation : undefined;
    const subs = isObject(install) ? install.activeSubscriptions : undefined;
    if (!Array.isArray(subs) || !subs.every(isObject)) throw new Unexpected();
    const active = subs.find((s) => s.status === "ACTIVE");
    const charge = active ? parseCharge(active) : null;
    const asked = statusOf ? statusesOf(data, pendingId ? 2 : 1) : null;
    const pending = pendingId ? { pendingStatus: asked ? asked[1]! : pendingStatusOf(data) } : {};
    const subject = asked ? { subject: { status: asked[0]!, activeId: charge?.id ?? null } } : {};
    return { charge: charge?.test && !developmentStore ? null : charge, developmentStore, ...pending, ...subject };
  } catch (err) {
    throw asChargeError("read", err, shopDomain);
  }
}

/** The `pending` node's status; null when Shopify has no such subscription. */
function pendingStatusOf(data: unknown): string | null {
  if (!isObject(data) || !("pending" in data)) throw new Unexpected();
  const node = data.pending;
  if (node === null) return null;
  if (!isObject(node)) throw new Unexpected();
  return typeof node.status === "string" ? node.status : null;
}

/** The statuses of the charges asked for by id; null for one Shopify doesn't know. */
function statusesOf(data: unknown, count: number): (string | null)[] {
  const nodes = isObject(data) ? data.nodes : undefined;
  if (!Array.isArray(nodes) || nodes.length !== count) throw new Unexpected();
  return nodes.map((node) => {
    if (node === null) return null;
    if (!isObject(node) || typeof node.status !== "string") throw new Unexpected();
    return node.status;
  });
}

/** Shopify's approval page: `https:` on `admin.shopify.com` or the store's own myshopify host. */
function confirmationUrlOk(url: string, shopDomain: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && (u.hostname === "admin.shopify.com" || u.hostname === shopDomain);
}

/** `<origin>/api/shopify/billing/return?shop=<shop>`; null when the origin isn't an http(s) origin. */
function returnUrlFor(origin: string, shopDomain: string): string | null {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") return null;
  const url = new URL("/api/shopify/billing/return", base.origin);
  url.searchParams.set("shop", shopDomain);
  return url.toString();
}

/** The `userErrors` of a mutation payload: refused when there are any, unexpected when the list is missing. */
function checkUserErrors(payload: unknown): asserts payload is Record<string, unknown> {
  if (!isObject(payload) || !Array.isArray(payload.userErrors)) throw new Unexpected();
  if (payload.userErrors.length > 0) throw new ShopifyChargeError("refused");
}

async function cancelById(client: ShopifyClient, id: string, prorate: boolean): Promise<void> {
  const data = await client.query<unknown>(CANCEL, { id, prorate });
  checkUserErrors(isObject(data) ? data.appSubscriptionCancel : undefined);
}

export type ShopifyChargeResult = { confirmationUrl: string } | { kept: PlanId; message: string };

/**
 * Whether the charge waiting for approval in a store is a test charge, from what Shopify says about the
 * store now (HUI stores no kind for an unapproved charge). Null when Shopify can't be asked: the
 * caller then holds, as for a charge of its own kind.
 */
async function waitingKind(db: Db, shopDomain: string, deps: { fetch?: FetchLike; now?: Date }): Promise<boolean | null> {
  try {
    return partnerDevelopment(await shopifyStoreClient(db, shopDomain, deps).query<unknown>(SHOP_PLAN));
  } catch (err) {
    logFailure("check of a store with a waiting charge", err, shopDomain);
    return null;
  }
}

type Outcome = { ok: true; result: ShopifyChargeResult } | { ok: false; error: unknown };

/**
 * Creates the HUI charge for `plan` / `interval` in the store and returns Shopify's approval page.
 * Refuses (`ShopifyChargeError`): a store not live-linked to a site of the account (`not_linked`)
 * or not installed (`not_installed`); then, under the account's charge lock, a store that isn't the
 * account's billing store while another one pays, or while another one has a charge HUI created
 * less than 48 hours ago that waits for approval (`other_store_billed`; real charges and test
 * charges never block each other, ruling R22: Shopify is asked which kind each store takes), Agency for an account with
 * more unpaused sites than Agency includes without `confirmPause` (`confirm_pause_required`; never for a test charge), the
 * plan the store already pays for, a `userErrors` reply or an approval page HUI doesn't recognise
 * (`refused`), and any Admin API failure (`unavailable`).
 *
 * When the charge starts follows `shopifyPlanMove`: at or below what the store has paid for, at the
 * next billing cycle; above it, now. A development store's charge is a test charge.
 * Every created charge (a first one too) records its subscription id and creation time as pending,
 * over an earlier one, and gets its own row in `shopify_created_charges` (its plan and how it
 * replaces another), so a page approved late is read right. HUI never cancels an unapproved charge (Shopify refuses to, and it bills
 * nothing and expires, ruling R23). Choosing the plan the store is already charged for (the lower one
 * of a waiting downgrade included) changes nothing: `{ kept }` while a change waits for approval,
 * else refused. While an approved change waits for the paid time to end, every other change at or
 * below the paid plan is refused (`locked`, ruling R26). Nothing is granted.
 */
export async function createShopifyCharge(
  db: Db,
  args: { accountId: string; shopDomain: string; plan: PlanId; interval: Interval; confirmPause?: boolean; origin: string },
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<ShopifyChargeResult> {
  const now = deps.now ?? new Date();
  const { accountId, shopDomain, plan, interval } = args;
  if (!isShopDomain(shopDomain)) throw new ShopifyChargeError("not_linked");
  if (!Object.hasOwn(PLAN_RANK, plan) || (interval !== "month" && interval !== "year")) throw new ShopifyChargeError("refused");
  const returnUrl = returnUrlFor(args.origin, shopDomain);
  if (!returnUrl) throw new ShopifyChargeError("refused");

  const [linked] = await db
    .select({ id: sites.id })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .where(and(eq(sites.accountId, accountId), eq(connections.shopDomain, shopDomain), liveShopifyLink()))
    .limit(1);
  if (!linked) throw new ShopifyChargeError("not_linked");
  const [installed] = await db
    .select({ status: shopifyInstallations.status })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shopDomain));
  if (!installed || installed.status !== "active") throw new ShopifyChargeError("not_installed");

  // A Shopify refusal or failure is returned from the transaction, not thrown, so a token refreshed
  // on the way (refresh tokens rotate) is committed whatever Shopify answers. A database error
  // still rolls everything back, the refreshed token included (the store then needs reconnecting).
  const outcome: Outcome = await db.transaction(async (tx): Promise<Outcome> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${accountId}`}))`);
    const t = tx as unknown as Db;
    const fail = (error: unknown): Outcome => ({ ok: false, error });

    const client = shopifyStoreClient(t, shopDomain, deps);
    // Asked once: a development store takes a test charge, any other store a real one.
    let asked: Promise<boolean> | null = null;
    const takesTest = () => (asked ??= client.query<unknown>(SHOP_PLAN).then(partnerDevelopment));

    // The billing store is the best live store with a charge of the same kind; a remainder (paid time left) bills nothing and blocks no store.
    const elsewhere = (await shopifyPayingStores(t, accountId, now)).some((s) => s.source === "store" && s.shopDomain !== shopDomain);
    const waiting = await t
      .select({ shopDomain: shopifyInstallations.shopDomain, shopName: shopifyInstallations.shopName })
      .from(sites)
      .innerJoin(connections, eq(connections.siteId, sites.id))
      .innerJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
      .where(
        and(
          eq(sites.accountId, accountId),
          liveShopifyLink(),
          ne(shopifyInstallations.shopDomain, shopDomain),
          ne(shopifyInstallations.status, "uninstalled"),
          isNotNull(shopifyInstallations.billingPendingSubscriptionId),
          gt(shopifyInstallations.billingPendingCreatedAt, new Date(now.getTime() - SHOPIFY_PENDING_HOLD_MS)),
        ),
      );
    if (elsewhere || waiting.length > 0) {
      let test: boolean;
      try {
        test = await takesTest();
      } catch (err) {
        return fail(err);
      }
      const billingStore = await accountBillingStore(t, accountId, { test }, now);
      if (billingStore && billingStore.shopDomain !== shopDomain) return fail(new ShopifyChargeError("other_store_billed"));
      if (!billingStore) {
        for (const other of waiting) {
          if ((await waitingKind(t, other.shopDomain, deps)) === !test) continue;
          return fail(new ShopifyChargeError("other_store_billed", shopifyPendingElsewhereMessage(other.shopName || other.shopDomain)));
        }
      }
    }
    const [row] = await t.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain));
    if (!row || row.status !== "active") return fail(new ShopifyChargeError("not_installed"));
    const state = await storePlanState(t, accountId, shopDomain, now);
    const move = shopifyPlanMove(state, { plan, interval });
    const unapproved = row.billingPendingSubscriptionId !== null && row.billingPendingSubscriptionId !== row.billingSubscriptionId;

    if (move.when === "current" || move.when === "scheduled") {
      const scheduled = move.when === "scheduled" && state.keptUntil ? shopifyChangeScheduledMessage(plan, state.keptUntil) : null;
      if (!unapproved) return fail(new ShopifyChargeError("refused", scheduled ?? SHOPIFY_CURRENT_PLAN_MESSAGE));
      return { ok: true, result: { kept: plan, message: scheduled ? `${scheduled} ${UNAPPROVED_EXPIRES}` : shopifyPlanKeptMessage(plan) } };
    }
    if (move.when === "locked") return fail(new ShopifyChargeError("refused", state.keptUntil ? shopifyPlanLockedMessage(move, formatDay(state.keptUntil)) : undefined));

    if (plan === "agency" && args.confirmPause !== true) {
      const [{ n }] = await t
        .select({ n: count() })
        .from(sites)
        .where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt)));
      if (n > PLANS.agency.includedSites) {
        // A test charge sets no limit of ten: there is nothing to confirm.
        try {
          if (!(await takesTest())) return fail(new ShopifyChargeError("confirm_pause_required"));
        } catch (err) {
          return fail(err);
        }
      }
    }

    let created: { id: string; confirmationUrl: string };
    try {
      const test = await takesTest();
      const charge = shopifyChargeFor(plan, interval);
      const data = await client.query<unknown>(CREATE, {
        name: charge.name,
        returnUrl,
        test,
        replacementBehavior: move.behavior,
        lineItems: [{ plan: { appRecurringPricingDetails: { price: { amount: charge.amount, currencyCode: charge.currencyCode }, interval: charge.interval } } }],
      });
      const payload = isObject(data) ? data.appSubscriptionCreate : undefined;
      checkUserErrors(payload);
      const url = payload.confirmationUrl;
      const id = isObject(payload.appSubscription) ? payload.appSubscription.id : undefined;
      if (typeof url !== "string" || !confirmationUrlOk(url, shopDomain) || typeof id !== "string" || !id) {
        return fail(new ShopifyChargeError("refused"));
      }
      created = { id, confirmationUrl: url };
    } catch (err) {
      return fail(err);
    }

    await t
      .update(shopifyInstallations)
      .set({ billingPendingSubscriptionId: created.id, billingPendingCreatedAt: now, updatedAt: new Date() })
      .where(eq(shopifyInstallations.shopDomain, shopDomain));
    await t
      .insert(shopifyCreatedCharges)
      .values({
        id: created.id,
        shopDomain,
        plan,
        interval,
        replacementBehavior: move.behavior,
        createdAt: now,
      })
      .onConflictDoNothing();
    return { ok: true, result: { confirmationUrl: created.confirmationUrl } };
  });

  if (!outcome.ok) throw asChargeError("create", outcome.error, shopDomain);
  return outcome.result;
}

/** Records that HUI knows these charges were active once (`shopify_created_charges.seen_active_at`); the first time stands. */
export async function markSeenActive(db: Db, ids: string[], now: Date): Promise<void> {
  await db
    .update(shopifyCreatedCharges)
    .set({ seenActiveAt: now })
    .where(and(inArray(shopifyCreatedCharges.id, ids), isNull(shopifyCreatedCharges.seenActiveAt)));
}

/**
 * How long before the last answer HUI stored a charge can have been created and still have been
 * approved after it: Shopify's "about two days", with a day to spare.
 */
const APPROVABLE_MS = SHOPIFY_PENDING_HOLD_MS + 24 * 60 * 60_000;

/**
 * The charges HUI created in the store that were approved and then replaced without HUI seeing them
 * active, when `activeId` is newly active. Asks Shopify (one request) only when a charge could be one:
 * created no earlier than `APPROVABLE_MS` before `since` (the last stored answer) and never seen
 * active. `CANCELLED` is the proof: an unapproved charge can't be cancelled (it stays `PENDING`, or is
 * `DECLINED` or `EXPIRED`), and HUI's own cancels are marked as seen. Throws
 * `ShopifyChargeError("unavailable")` when Shopify can't say.
 */
export async function missedCharges(
  db: Db,
  shopDomain: string,
  activeId: string,
  since: Date | null,
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<{ id: string; plan: PlanId; interval: Interval; behavior: ShopifyReplacementBehavior }[]> {
  const open = await db
    .select({ id: shopifyCreatedCharges.id, plan: shopifyCreatedCharges.plan, interval: shopifyCreatedCharges.interval, behavior: shopifyCreatedCharges.replacementBehavior })
    .from(shopifyCreatedCharges)
    .where(
      and(
        eq(shopifyCreatedCharges.shopDomain, shopDomain),
        ne(shopifyCreatedCharges.id, activeId),
        isNull(shopifyCreatedCharges.seenActiveAt),
        since ? gt(shopifyCreatedCharges.createdAt, new Date(since.getTime() - APPROVABLE_MS)) : undefined,
      ),
    );
  if (open.length === 0) return [];
  try {
    const data = await shopifyStoreClient(db, shopDomain, deps).query<unknown>(STATUSES, { ids: open.map((c) => c.id) });
    const statuses = statusesOf(data, open.length);
    const nodes = (data as { nodes: ({ test?: unknown } | null)[] }).nodes;
    // A test charge was never paid for.
    return open.filter((_, i) => statuses[i] === "CANCELLED" && nodes[i]?.test !== true);
  } catch (err) {
    throw asChargeError("check of earlier charges", err, shopDomain);
  }
}

/**
 * Cancels one charge of the store by its subscription id, with or without a prorated credit.
 * Always by the id the caller decided on, never one read again here. Leaves the stored state as it is.
 */
export async function cancelShopifyChargeById(
  db: Db,
  shopDomain: string,
  subscriptionId: string,
  opts: { prorate: boolean },
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<void> {
  if (!isShopDomain(shopDomain)) throw new ShopifyChargeError("not_installed");
  try {
    await cancelById(shopifyStoreClient(db, shopDomain, deps), subscriptionId, opts.prorate);
    // Cancelled by HUI, so never to be taken for one that another charge replaced.
    await markSeenActive(db, [subscriptionId], deps.now ?? new Date());
  } catch (err) {
    throw asChargeError("cancel", err, shopDomain);
  }
}

/**
 * What Shopify says about one charge now, always by its own id:
 * - `over`: declined, expired, cancelled or unknown to Shopify, and no other charge is active;
 * - `active`: it is the store's active charge;
 * - `replaced`: another charge is active;
 * - `unknown`: anything else. A `FROZEN` charge (not paid, can resume billing) is not active and
 *   not over either. Also when the read fails.
 */
export async function shopifyChargeState(
  db: Db,
  shopDomain: string,
  subscriptionId: string,
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<"over" | "active" | "replaced" | "unknown"> {
  try {
    const { subject } = await readShopifyCharge(db, shopDomain, { ...deps, pendingId: null, statusOf: subscriptionId });
    if (!subject) return "unknown";
    if (subject.activeId !== null) return subject.activeId === subscriptionId ? "active" : "replaced";
    return isGone(subject.status) ? "over" : "unknown";
  } catch (err) {
    if (!(err instanceof ShopifyChargeError)) throw err;
    return "unknown";
  }
}

const isGone = (status: string | null) => status === null || SHOPIFY_CHARGE_GONE.has(status);

/**
 * Cancels one charge and says what came of it. Shopify accepts a cancel of a charge that is already
 * cancelled, and a failed cancel may still have been applied (a timeout), so either way Shopify is
 * asked once about that very charge:
 * - `over`: Shopify accepted the cancel and no other charge is active, or the charge is over (`shopifyChargeState`);
 * - `refused`: Shopify refused and the charge is still active;
 * - `unknown`: anything else (the read failed, the charge is frozen, another one is active, or it
 *   is still active after a cancel that got no answer and may yet apply).
 *
 * Never for a charge the merchant hasn't approved: Shopify refuses (ruling R23).
 */
export async function cancelAndConfirm(
  db: Db,
  shopDomain: string,
  subscriptionId: string,
  opts: { prorate: boolean },
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<"over" | "refused" | "unknown"> {
  let refused: boolean;
  try {
    await cancelShopifyChargeById(db, shopDomain, subscriptionId, { prorate: opts.prorate }, deps);
    // Shopify also accepts this for a charge that was already cancelled, for example by one that replaced it.
    return (await shopifyChargeState(db, shopDomain, subscriptionId, deps)) === "replaced" ? "unknown" : "over";
  } catch (err) {
    if (!(err instanceof ShopifyChargeError)) throw err;
    refused = err.code === "refused";
  }
  const state = await shopifyChargeState(db, shopDomain, subscriptionId, deps);
  return state === "over" ? "over" : state === "active" && refused ? "refused" : "unknown";
}

/**
 * Records that HUI is about to ask Shopify to cancel this active charge (committed before the
 * request, so a later read can keep the paid time if HUI never learns the outcome). False when the
 * store's stored charge is another one by now.
 */
export async function markCancelRequested(db: Db, shopDomain: string, subscriptionId: string): Promise<boolean> {
  const marked = await db
    .update(shopifyInstallations)
    .set({ billingCancelRequestedId: subscriptionId })
    .where(and(eq(shopifyInstallations.shopDomain, shopDomain), or(isNull(shopifyInstallations.billingSubscriptionId), eq(shopifyInstallations.billingSubscriptionId, subscriptionId))))
    .returning({ shopDomain: shopifyInstallations.shopDomain });
  return marked.length > 0;
}

/** Forgets a cancel request: the one for `subscriptionId`. */
export async function clearCancelRequested(db: Db, shopDomain: string, subscriptionId: string): Promise<void> {
  await db
    .update(shopifyInstallations)
    .set({ billingCancelRequestedId: null })
    .where(and(eq(shopifyInstallations.shopDomain, shopDomain), eq(shopifyInstallations.billingCancelRequestedId, subscriptionId)));
}
