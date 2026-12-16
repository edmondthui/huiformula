/**
 * A store's HUI charge through Shopify's Billing API (spec D12): HUI creates it, reads it and
 * cancels it with the store's own token. Prices come only from `PLANS` (`shopifyChargeFor`).
 *
 * Nothing here grants a plan: a created charge waits for the merchant's approval on Shopify's
 * page, and the stored state follows a later Admin API read (Task 7). A change of plan only
 * records the new subscription's id as pending.
 *
 * Every thrown message is fixed copy. Logs carry the error's name and the shop domain only: never
 * a token, a subscription id or a `confirmationUrl` (it carries a signature).
 */
import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { isShopDomain } from "@/lib/connectors/shopify-oauth";
import { liveShopifyLink } from "@/lib/connectors/shopify-links";
import { shopifyStoreClient } from "@/lib/connectors/shopify-tokens";
import type { ShopifyClient } from "@/lib/connectors/shopify-client";
import { isShopifyDowngrade, PLAN_RANK, PLANS, planFromShopifyCharge, shopifyChargeFor, tierOrStarter, type Interval, type PlanId } from "./plans";
import { getShopifyAccountPlan } from "./shopify-account-plan";

export type ShopifyChargeErrorCode = "not_linked" | "not_installed" | "other_store_billed" | "confirm_pause_required" | "refused" | "unavailable";

const MESSAGES: Record<ShopifyChargeErrorCode, string> = {
  not_linked: "This Shopify store isn't connected to one of your sites.",
  not_installed: "HUI isn't installed in this Shopify store. Install it again to choose a plan.",
  other_store_billed: "Your plan is already billed through another Shopify store. Change it there.",
  confirm_pause_required: `Agency through Shopify covers ${PLANS.agency.includedSites} sites. Confirm which sites will pause to go on.`,
  refused: "Shopify didn't accept this plan change.",
  unavailable: "Shopify isn't available right now. Try again in a minute.",
};

/** Choosing the plan and interval the store already pays for. */
export const SHOPIFY_CURRENT_PLAN_MESSAGE = "This is already your plan.";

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
 * while Shopify says the store is a development store. Throws `ShopifyChargeError("unavailable")`
 * on any HTTP, GraphQL or shape error: a failure is never "no charge".
 */
export async function readShopifyCharge(
  db: Db,
  shopDomain: string,
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<{ charge: ShopifyCharge | null; developmentStore: boolean }> {
  try {
    if (!isShopDomain(shopDomain)) throw new ShopifyChargeError("unavailable");
    const data = await shopifyStoreClient(db, shopDomain, deps).query<unknown>(APP_SUBSCRIPTIONS);
    const developmentStore = partnerDevelopment(data);
    const install = isObject(data) ? data.currentAppInstallation : undefined;
    const subs = isObject(install) ? install.activeSubscriptions : undefined;
    if (!Array.isArray(subs) || !subs.every(isObject)) throw new Unexpected();
    const active = subs.find((s) => s.status === "ACTIVE");
    if (!active) return { charge: null, developmentStore };
    const charge = parseCharge(active);
    if (!charge.known) console.warn(`shopify charge not recognised, read as starter: ${shopDomain}`);
    return { charge: charge.test && !developmentStore ? null : charge, developmentStore };
  } catch (err) {
    throw asChargeError("read", err, shopDomain);
  }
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

type Outcome = { ok: true; confirmationUrl: string } | { ok: false; error: unknown };

/**
 * Creates the HUI charge for `plan` / `interval` in the store and returns Shopify's approval page.
 * Refuses (`ShopifyChargeError`): a store not live-linked to a site of the account (`not_linked`)
 * or not installed (`not_installed`); then, under the account's charge lock, a store that isn't the
 * account's billing store while another one pays (`other_store_billed`), Agency for an account with
 * more unpaused sites than Agency includes without `confirmPause` (`confirm_pause_required`), the
 * plan the store already pays for, a `userErrors` reply or an approval page HUI doesn't recognise
 * (`refused`), and any Admin API failure (`unavailable`).
 *
 * A downgrade from the store's stored active charge starts at the next billing cycle; a first
 * charge and an upgrade are `STANDARD`. A development store's charge is a test charge. A change of
 * plan records the new subscription's id as pending (an earlier pending one is cancelled first,
 * best effort, unless it is the active charge); a first charge records nothing. Nothing is granted.
 */
export async function createShopifyCharge(
  db: Db,
  args: { accountId: string; shopDomain: string; plan: PlanId; interval: Interval; confirmPause?: boolean; origin: string },
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<{ confirmationUrl: string }> {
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

  // Nothing thrown out of the transaction once a request was sent: a token refreshed on the way
  // (refresh tokens rotate) must be committed whatever Shopify answers next.
  const outcome: Outcome = await db.transaction(async (tx): Promise<Outcome> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`shopify-charge:${accountId}`}))`);
    const t = tx as unknown as Db;
    const fail = (error: unknown): Outcome => ({ ok: false, error });

    const account = await getShopifyAccountPlan(t, accountId);
    if (account && account.billing.shopDomain !== shopDomain) return fail(new ShopifyChargeError("other_store_billed"));
    const [row] = await t.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain));
    if (!row || row.status !== "active") return fail(new ShopifyChargeError("not_installed"));
    const stored = row.billingStatus === "active" ? { plan: tierOrStarter(row.billingPlan), interval: row.billingInterval } : null;
    if (stored && stored.plan === plan && stored.interval === interval) return fail(new ShopifyChargeError("refused", SHOPIFY_CURRENT_PLAN_MESSAGE));

    if (plan === "agency" && args.confirmPause !== true) {
      const [{ n }] = await t
        .select({ n: count() })
        .from(sites)
        .where(and(eq(sites.accountId, accountId), isNull(sites.pausedAt)));
      if (n > PLANS.agency.includedSites) return fail(new ShopifyChargeError("confirm_pause_required"));
    }

    const client = shopifyStoreClient(t, shopDomain, deps);
    let created: { id: string; confirmationUrl: string };
    try {
      const test = partnerDevelopment(await client.query<unknown>(SHOP_PLAN));
      const charge = shopifyChargeFor(plan, interval);
      const data = await client.query<unknown>(CREATE, {
        name: charge.name,
        returnUrl,
        test,
        replacementBehavior: stored && isShopifyDowngrade(stored, { plan, interval }) ? "APPLY_ON_NEXT_BILLING_CYCLE" : "STANDARD",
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

    if (stored) {
      const earlier = row.billingPendingSubscriptionId;
      if (earlier && earlier !== row.billingSubscriptionId && earlier !== created.id) {
        try {
          await cancelById(client, earlier, false);
        } catch (err) {
          logFailure("cancel of an earlier pending change", err, shopDomain);
        }
      }
      await t
        .update(shopifyInstallations)
        .set({ billingPendingSubscriptionId: created.id, updatedAt: new Date() })
        .where(eq(shopifyInstallations.shopDomain, shopDomain));
    }
    return { ok: true, confirmationUrl: created.confirmationUrl };
  });

  if (!outcome.ok) throw asChargeError("create", outcome.error, shopDomain);
  return { confirmationUrl: outcome.confirmationUrl };
}

/**
 * Cancels the store's stored active charge (`billingSubscriptionId`) through the Billing API, with
 * or without a prorated credit. Leaves the stored state as it is: the caller re-reads it.
 */
export async function cancelShopifyCharge(
  db: Db,
  shopDomain: string,
  opts: { prorate: boolean },
  deps: { fetch?: FetchLike; now?: Date } = {},
): Promise<void> {
  if (!isShopDomain(shopDomain)) throw new ShopifyChargeError("not_installed");
  const [row] = await db
    .select({ status: shopifyInstallations.status, id: shopifyInstallations.billingSubscriptionId })
    .from(shopifyInstallations)
    .where(eq(shopifyInstallations.shopDomain, shopDomain));
  if (!row || row.status !== "active") throw new ShopifyChargeError("not_installed");
  if (!row.id) throw new ShopifyChargeError("refused");
  try {
    await cancelById(shopifyStoreClient(db, shopDomain, deps), row.id, opts.prorate);
  } catch (err) {
    throw asChargeError("cancel", err, shopDomain);
  }
}
