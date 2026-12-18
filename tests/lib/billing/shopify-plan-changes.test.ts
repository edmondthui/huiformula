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
 * The account's tier after a change: the best of what was paid to `paidUntil` and, once it is billed,
 * the new plan. A deferred change is billed, and applies, exactly from `paidUntil`.
 */
async function expectPaidTierOnly(paid: Level, paidUntil: Date, next: Level, sub: FakeAppSubscription, at: Date, what: string) {
  const now = order(next) > order(paid);
  expect(sub.billsFrom, what).toBe((now ? at : paidUntil).toISOString());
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

  it("with a downgrade waiting, a higher plan starts now and every other choice is refused until the date", async () => {
    for (const [from, waiting] of PAIRS.filter(([a, b]) => order(b) < order(a))) {
      for (const end of endsFor(from)) {
        for (const to of LEVELS.filter((l) => !same(l, waiting))) {
          const what = `${label(from)} paid to ${end.toISOString()}, ${label(waiting)} waiting, then ${label(to)}`;
          await pays(from, end);
          await changeTo(waiting, new Date(NOW.getTime() + HOUR));
          const at = new Date(NOW.getTime() + 2 * HOUR);
          if (order(to) <= order(from)) {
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


  it("Agency paid, Starter waiting: Agency and Pro are refused until the date, then Starter is the plan and normal rules apply", async () => {
    await pays(["agency", "month"]);
    const live = await changeTo(["starter", "month"], T1);
    for (const level of [["agency", "month"], ["pro", "month"], ["pro", "year"]] as const) {
      const err = await choose(level, T2).catch((e: unknown) => e);
      expect(err, label(level)).toMatchObject({ code: "refused", message: "Your plan changes to Starter on January 5, 2027. You can choose another plan then." });
    }
    expect(shop.store.billing.subscriptions.at(-1)!.id).toBe(live.id);
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    const after = new Date(END.getTime() + HOUR);
    const sub = await changeTo(["pro", "month"], after);
    expect(sub).toMatchObject({ replacementBehavior: "STANDARD", billsFrom: after.toISOString() });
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
    await pays(["pro", "month"]);
    await changeTo(["starter", "month"], T1);
    await choose(["agency", "month"], T2);
    const pending = shop.store.billing.subscriptions.at(-1)!;
    expect(await choose(["starter", "month"], T2)).toEqual({
      kept: "starter",
      message: "Your change to Starter is already scheduled for January 5, 2027. The change you didn't approve expires on its own.",
    });
    expect(pending.status).toBe("PENDING");
    expect(shop.billingCalls("HuiAppSubscriptionCancel")).toEqual([]);
    expect(await remainders()).toMatchObject([{ plan: "pro" }]);
  });

  it("paid time left above a plan bought since: that time runs out before another plan at or below it", async () => {
    // Pro was cancelled with 10 days left, then Starter bought (charged) for 30 days.
    await pays(["starter", "month"], new Date(NOW.getTime() + 30 * DAY));
    const proEnd = new Date(NOW.getTime() + 10 * DAY);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: proEnd });
    await expect(choose(["pro", "month"], T1)).rejects.toMatchObject({ code: "refused", message: "Your plan changes to Starter on December 26, 2026. You can choose another plan then." });
    const after = new Date(proEnd.getTime() + HOUR);
    expect(await changeTo(["pro", "month"], after)).toMatchObject({ replacementBehavior: "STANDARD", billsFrom: after.toISOString() });
  });

  it("an old page approved while another change waits: paid time stays, and the newer choice is what waits", async () => {
    await pays(["agency", "month"]);
    await choose(["pro", "month"], T1);
    const old = shop.store.billing.subscriptions.at(-1)!;
    await changeTo(["starter", "month"], T1);
    shop.approveAppSubscription(old.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    expect((await getShopifyAccountPlan(db, "acct", T2))?.changesTo).toEqual({ plan: "pro", interval: "month", on: END });
    await expect(choose(["starter", "month"], T2)).rejects.toMatchObject({ message: "Your plan changes to Pro on January 5, 2027. You can choose another plan then." });
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() - 1000))).plan).toBe("agency");
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() + 1000))).plan).toBe("pro");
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

/**
 * Months of a merchant trying to keep a plan without paying: each day the fake Shopify bills what is
 * due, HUI reads the store, the merchant acts, and the account's tier must be one a bill covers.
 */
describe("no unpaid cycle, however often the plan is changed", () => {
  const DAYS = 130;
  type Paid = { plan: PlanId; from: number; to: number };

  async function live(act: (day: number, at: Date) => Promise<void>): Promise<Paid[]> {
    const bills: Paid[] = [];
    const billed = new Map<string, number>();
    const planOf = (sub: FakeAppSubscription) => sub.name.replace("HUI ", "").toLowerCase() as PlanId;
    const billDue = (at: Date) => {
      const sub = shop.store.billing.subscriptions.find((s) => s.status === "ACTIVE");
      if (!sub || at < new Date(sub.billsFrom!)) return;
      while (at >= new Date(sub.currentPeriodEnd!)) sub.currentPeriodEnd = new Date(new Date(sub.currentPeriodEnd!).getTime() + 30 * DAY).toISOString();
      const to = new Date(sub.currentPeriodEnd!).getTime();
      if (billed.get(sub.id) === to) return;
      bills.push({ plan: planOf(sub), from: billed.get(sub.id) ?? new Date(sub.billsFrom!).getTime(), to });
      billed.set(sub.id, to);
    };
    const paidAt = (t: number) => bills.filter((b) => b.from <= t && t < b.to).sort((a, b) => PLAN_RANK[b.plan] - PLAN_RANK[a.plan])[0]?.plan ?? null;
    for (let day = 0; day < DAYS; day += 1) {
      const at = new Date(NOW.getTime() + day * DAY + HOUR);
      billDue(at);
      await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
      // A minute on: HUI ignores an answer no newer than the last.
      const later = new Date(at.getTime() + 60_000);
      await act(day, later);
      billDue(later);
      const { plan } = await getAccountEntitlementById(db, "acct", later);
      const paid = paidAt(later.getTime());
      expect(plan ? PLAN_RANK[plan] : 0, `day ${day}: has ${plan}, paid ${paid}`).toBeLessThanOrEqual(paid ? PLAN_RANK[paid] : 0);
    }
    return bills;
  }

  it("downgrade and undo, every cycle: the undo is refused until the date, and Agency is then charged again", async () => {
    let refused = 0;
    const bills = await live(async (day, at) => {
      if (day === 0) return void (await changeTo(["agency", "month"], at));
      const state = (await db.select().from(shopifyInstallations))[0];
      if (state.billingPlan === "agency") {
        if (day % 10 === 5) await changeTo(["starter", "month"], at);
        return;
      }
      const tried = await choose(["agency", "month"], at).catch((e: ShopifyChargeError) => e);
      if (tried instanceof ShopifyChargeError) refused += 1;
      else {
        const sub = shop.store.billing.subscriptions.at(-1)!;
        shop.approveAppSubscription(sub.id, at);
        expect(sub.billsFrom).toBe(at.toISOString());
        await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
      }
    });
    expect(refused).toBeGreaterThan(50);
    expect(bills.filter((b) => b.plan === "agency").length).toBeGreaterThanOrEqual(4);
  }, 240_000);

  it("cancel and buy again, every few days: every purchase is charged that day", async () => {
    let bought = 0;
    const bills = await live(async (day, at) => {
      const sub = shop.store.billing.subscriptions.find((s) => s.status === "ACTIVE");
      if (sub && day % 7 === 3) {
        // What Cancel plan does: Shopify cancels, and the next read keeps the paid time.
        await db.update(shopifyInstallations).set({ billingCancelRequestedId: sub.id });
        sub.status = "CANCELLED";
        await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
      } else if (!sub && day % 7 === 0) {
        const next = await changeTo(bought % 2 === 0 ? ["pro", "month"] : ["starter", "month"], at);
        expect(next.billsFrom).toBe(at.toISOString());
        bought += 1;
      }
    });
    expect(bought).toBeGreaterThan(10);
    expect(bills.length).toBeGreaterThanOrEqual(bought);
  }, 240_000);
});
