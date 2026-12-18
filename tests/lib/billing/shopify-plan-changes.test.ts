/**
 * Every change of plan through Shopify, driven end to end against the fake's documented replacement
 * rules: HUI creates the charge, the merchant approves it, HUI reads the store. At every moment the
 * account's tier must be the best tier Shopify has been paid for: never more, never less.
 */
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountEntitlementById } from "@/lib/billing/entitlement";
import { PLAN_RANK, PLANS, shopifyChargeFor, type Interval, type PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan } from "@/lib/billing/shopify-account-plan";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { createShopifyCharge, ShopifyChargeError } from "@/lib/billing/shopify-charge";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeAppSubscription, type FakeShopify } from "../../helpers/fake-shopify";

const SHOP = "hui-dev-test.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const END = new Date(NOW.getTime() + 20 * DAY);
const YEAR_END = new Date(NOW.getTime() + 200 * DAY);

type Level = readonly [PlanId, Interval];
const LEVELS: Level[] = [
  ["starter", "month"],
  ["starter", "year"],
  ["pro", "month"],
  ["pro", "year"],
  ["agency", "month"],
  ["agency", "year"],
];
const label = (l: Level) => l.join(" ");
const same = (a: Level, b: Level) => a[0] === b[0] && a[1] === b[1];
const order = (l: Level) => PLAN_RANK[l[0]] * 2 + (l[1] === "year" ? 1 : 0);

let db: Db;
let shop: FakeShopify;

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  shop = fakeShopify();
  shop.store.billing.partnerDevelopment = false;
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  await db.insert(user).values({ id: "acct", name: "A", email: "a@x.com", emailVerified: true });
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://a.example/", domain: "a.example" }).returning();
  await db.insert(shopifyInstallations).values({
    shopDomain: SHOP,
    shopName: "Dev Test",
    appId: shop.store.clientId,
    scopes: shop.store.scope,
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    accessEnc: encryptSecret(shop.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
    refreshEnc: encryptSecret(shop.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
    tokenExpiresAt: new Date(NOW.getTime() + 300 * DAY),
    refreshExpiresAt: new Date(NOW.getTime() + 400 * DAY),
  });
  await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The store pays `level` in a cycle that ends at `end`, and HUI has read it. */
async function pays([plan, interval]: Level, end = END): Promise<FakeAppSubscription> {
  await db.delete(shopifyPlanRemainders);
  shop.store.billing.subscriptions = [];
  const c = shopifyChargeFor(plan, interval);
  const sub = shop.addAppSubscription({ name: c.name, amount: c.amount, interval: c.interval, currentPeriodEnd: end.toISOString(), billsFrom: NOW.toISOString() });
  await db
    .update(shopifyInstallations)
    .set({
      billingStatus: "active",
      billingPlan: plan,
      billingInterval: interval,
      billingPeriodEnd: end,
      billingSubscriptionId: sub.id,
      billingPendingSubscriptionId: null,
      billingPendingCreatedAt: null,
      billingCheckedAt: NOW,
      billingAttemptedAt: NOW,
    })
    .where(eq(shopifyInstallations.shopDomain, SHOP));
  return sub;
}

const choose = ([plan, interval]: Level, at: Date) =>
  createShopifyCharge(db, { accountId: "acct", shopDomain: SHOP, plan, interval, origin: "https://huiformula.com" }, { fetch: shop.fetch, now: at });

/** Chooses a plan in HUI, approves it in Shopify and reads the store again. */
async function changeTo(level: Level, at: Date): Promise<FakeAppSubscription> {
  const result = await choose(level, at);
  expect(result, label(level)).toHaveProperty("confirmationUrl");
  const sub = shop.store.billing.subscriptions.at(-1)!;
  shop.approveAppSubscription(sub.id, at);
  expect(await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true })).toBe("active");
  return sub;
}

/**
 * The account's tier after a change: the best of what was paid to `paidUntil` and, once it applies, the
 * new plan. A deferred change is never billed before `paidUntil`, and applies from then on (Shopify
 * may bill it up to a monthly cycle later, see `billsFrom`).
 */
async function expectPaidTierOnly(paid: Level, paidUntil: Date, next: Level, sub: FakeAppSubscription, at: Date, what: string) {
  const now = order(next) > order(paid);
  if (now) expect(sub.billsFrom, what).toBe(at.toISOString());
  else {
    const late = new Date(sub.billsFrom!).getTime() - paidUntil.getTime();
    expect(late, what).toBeGreaterThanOrEqual(0);
    expect(late, what).toBeLessThanOrEqual(31 * DAY);
  }
  for (const t of [new Date(at.getTime() + 1000), new Date(paidUntil.getTime() - 1000), new Date(paidUntil.getTime() + 1000)]) {
    const tiers = [...(t < paidUntil ? [paid[0]] : []), ...(now || t >= paidUntil ? [next[0]] : [])];
    const best = tiers.sort((a, b) => PLAN_RANK[b] - PLAN_RANK[a])[0];
    expect((await getAccountEntitlementById(db, "acct", t)).plan, `${what} at ${t.toISOString()}`).toBe(best);
  }
}

const PAIRS = LEVELS.flatMap((from) => LEVELS.filter((to) => !same(from, to)).map((to) => [from, to] as const));

/** Cycle ends to try: 20 days left, and for an annual plan also 200. */
const endsFor = (from: Level) => (from[1] === "year" ? [END, YEAR_END] : [END]);

describe("a change of plan, against Shopify's replacement rules", () => {
  it.each(PAIRS.map(([from, to]) => ({ name: `${label(from)} → ${label(to)}`, from, to })))("$name: the account has exactly the tier it paid for", async ({ from, to }) => {
    for (const end of endsFor(from)) {
      await pays(from, end);
      const at = new Date(NOW.getTime() + HOUR);
      const sub = await changeTo(to, at);
      const up = order(to) > order(from);
      expect(sub.replacementBehavior).toBe(!up ? "APPLY_ON_NEXT_BILLING_CYCLE" : from[1] === "year" && to[1] === "month" ? "APPLY_IMMEDIATELY" : "STANDARD");
      expect(sub.billsFrom).toBe((up ? at : end).toISOString());
      await expectPaidTierOnly(from, end, to, sub, at, "after the change");
    }
  });

  it("with a downgrade waiting, every further choice leaves the tier that is paid for, or waits", async () => {
    for (const [from, waiting] of PAIRS.filter(([a, b]) => order(b) < order(a))) {
      for (const end of endsFor(from)) {
        for (const to of LEVELS.filter((l) => !same(l, waiting))) {
          const what = `${label(from)} paid to ${end.toISOString()}, ${label(waiting)} waiting, then ${label(to)}`;
          await pays(from, end);
          await changeTo(waiting, new Date(NOW.getTime() + HOUR));
          const at = new Date(NOW.getTime() + 2 * HOUR);
          // Shopify would start it at the waiting charge's own period end: too early or far too late.
          if (order(to) <= order(from) && (waiting[1] === "year" || end === YEAR_END)) {
            const created = shop.billingCalls("HuiAppSubscriptionCreate").length;
            const err = await choose(to, at).catch((e: unknown) => e);
            expect(err, what).toBeInstanceOf(ShopifyChargeError);
            expect((err as Error).message, what).toBe(`Your plan changes to ${PLANS[waiting[0]].name} on ${end === END ? "January 5, 2027" : "July 4, 2027"}. You can choose another plan then.`);
            expect(shop.billingCalls("HuiAppSubscriptionCreate"), what).toHaveLength(created);
            continue;
          }
          const sub = await changeTo(to, at);
          await expectPaidTierOnly(from, end, to, sub, at, what);
        }
      }
    }
  }, 240_000);
});

describe("choosing a plan while a downgrade waits", () => {
  const T1 = new Date(NOW.getTime() + HOUR);
  const T2 = new Date(NOW.getTime() + 2 * HOUR);
  const remainders = () => db.select().from(shopifyPlanRemainders);

  it("Agency paid, Starter waiting, pick Pro: nothing is charged today and Agency stays to the cycle end", async () => {
    await pays(["agency", "month"]);
    await changeTo(["starter", "month"], T1);
    const sub = await changeTo(["pro", "month"], T2);
    expect(sub.replacementBehavior).toBe("APPLY_ON_NEXT_BILLING_CYCLE");
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    expect((await getShopifyAccountPlan(db, "acct", T2))?.changesTo).toEqual({ plan: "pro", interval: "month", on: END });
  });

  it("Agency paid, Starter waiting, pick Agency: undone, and nothing is charged before the paid time ends", async () => {
    await pays(["agency", "month"]);
    const waiting = await changeTo(["starter", "month"], T1);
    const due = waiting.currentPeriodEnd;
    const sub = await changeTo(["agency", "month"], T2);
    expect(sub).toMatchObject({ replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE", billsFrom: due });
    expect(new Date(due!).getTime()).toBeGreaterThan(END.getTime());
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    expect((await getShopifyAccountPlan(db, "acct", T2))?.changesTo).toBeNull();
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() + 1000))).plan).toBe("agency");
  });

  it("annual paid, monthly waiting: no change but a higher plan until the paid year ends, then any", async () => {
    await pays(["pro", "year"], YEAR_END);
    const live = await changeTo(["pro", "month"], T1);
    expect((await getShopifyAccountPlan(db, "acct", T1))?.changesTo).toMatchObject({ plan: "pro", interval: "month", on: YEAR_END });
    const refusal = (await choose(["pro", "year"], T2).catch((e: unknown) => e)) as ShopifyChargeError;
    expect(refusal).toMatchObject({ code: "refused", message: "Your plan changes to Pro on July 4, 2027. You can choose another plan then." });
    expect(shop.store.billing.subscriptions.at(-1)!.id).toBe(live.id);
    const up = await changeTo(["agency", "month"], T2);
    expect(up.billsFrom).toBe(T2.toISOString());
  });

  it("Pro paid, Starter waiting, pick Agency: it applies now and the Pro remainder is cleared on activation", async () => {
    await pays(["pro", "month"]);
    await changeTo(["starter", "month"], T1);
    const url = await choose(["agency", "month"], T2);
    expect(url).toHaveProperty("confirmationUrl");
    const sub = shop.store.billing.subscriptions.at(-1)!;
    expect(sub.replacementBehavior).toBe("STANDARD");
    // Not approved yet: the paid time is still there.
    expect(await remainders()).toHaveLength(1);
    shop.approveAppSubscription(sub.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    expect(await remainders()).toEqual([]);
    expect((await getAccountEntitlementById(db, "acct", T2)).plan).toBe("agency");
  });

  it("choosing the waiting lower plan again says it is already scheduled and asks Shopify nothing", async () => {
    await pays(["agency", "month"]);
    await changeTo(["starter", "month"], T1);
    const before = shop.calls.length;
    const err = await choose(["starter", "month"], T2).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShopifyChargeError);
    expect((err as Error).message).toBe("Your change to Starter is already scheduled for January 5, 2027.");
    expect(shop.calls).toHaveLength(before);
  });

  it("choosing the waiting lower plan leaves a newer unapproved change to expire", async () => {
    await pays(["agency", "month"]);
    await changeTo(["starter", "month"], T1);
    await choose(["pro", "month"], T2);
    const pending = shop.store.billing.subscriptions.at(-1)!;
    expect(await choose(["starter", "month"], T2)).toEqual({
      kept: "starter",
      message: "Your change to Starter is already scheduled for January 5, 2027. The change you didn't approve expires on its own.",
    });
    expect(pending.status).toBe("PENDING");
    expect(shop.billingCalls("HuiAppSubscriptionCancel")).toEqual([]);
    expect(await remainders()).toMatchObject([{ plan: "agency" }]);
  });

  it("paid time left above a plan bought since: the same plan again waits for that time to end", async () => {
    // Pro was cancelled with 10 days left, then Starter bought (charged) for 30 days.
    await pays(["starter", "month"], new Date(NOW.getTime() + 30 * DAY));
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: new Date(NOW.getTime() + 10 * DAY) });
    const sub = await changeTo(["pro", "month"], T1);
    expect(sub).toMatchObject({ replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE" });
  });

  it("an old approval page HUI no longer has the id of: the paid time is kept all the same", async () => {
    await pays(["agency", "month"]);
    await choose(["starter", "month"], T1);
    const old = shop.store.billing.subscriptions.at(-1)!;
    await choose(["pro", "month"], T1);
    expect((await db.select().from(shopifyInstallations))[0].billingPendingSubscriptionId).not.toBe(old.id);
    shop.approveAppSubscription(old.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() - 1000))).plan).toBe("agency");
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() + 1000))).plan).toBe("starter");
  });

  it("a new plan below paid time left after a cancel keeps that time", async () => {
    await pays(["starter", "month"]);
    shop.store.billing.subscriptions[0].status = "CANCELLED";
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    const sub = await changeTo(["starter", "month"], T1);
    expect(sub).toMatchObject({ replacementBehavior: "STANDARD", billsFrom: T1.toISOString() });
    expect(await remainders()).toMatchObject([{ plan: "pro", endsAt: END }]);
  });
});
