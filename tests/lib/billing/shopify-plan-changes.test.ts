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
import { getShopifyAccountPlan, shopifyStartingLater } from "@/lib/billing/shopify-account-plan";
import { refreshShopifyBilling } from "@/lib/billing/shopify-billing";
import { cancelShopifyChargeById, createShopifyCharge, ShopifyChargeError } from "@/lib/billing/shopify-charge";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyCreatedCharges, shopifyInstallations, shopifyPlanRemainders, sites, user } from "@/lib/db/schema";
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
      billingBillsFrom: null,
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
            expect((err as Error).message, what).toBe(`Your plan changes to ${PLANS[waiting[0]].name} on ${end === END ? "January 5, 2027" : "July 4, 2027"}${waiting[0] === from[0] ? ", billed monthly" : ""}. You can choose another plan then.`);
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
    expect(refusal).toMatchObject({ code: "refused", message: "Your plan changes to Pro on July 4, 2027, billed monthly. You can choose another plan then." });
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

  it("an old page approved while another change waits: paid time stays, and the newer choice starts when Shopify bills it", async () => {
    await pays(["agency", "month"]);
    await choose(["pro", "month"], T1);
    const old = shop.store.billing.subscriptions.at(-1)!;
    await changeTo(["starter", "month"], T1);
    shop.approveAppSubscription(old.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    expect(await remainders()).toMatchObject([{ plan: "agency", endsAt: END }]);
    expect((await getShopifyAccountPlan(db, "acct", T2))?.changesTo).toEqual({ plan: "pro", interval: "month", on: new Date(old.billsFrom!) });
    await expect(choose(["starter", "month"], T2)).rejects.toMatchObject({ message: "Your plan changes to Pro on January 15, 2027. You can choose another plan then." });
    expect((await getAccountEntitlementById(db, "acct", new Date(END.getTime() - 1000))).plan).toBe("agency");
    // Shopify bills Pro only at the end of the Starter charge it replaced: nothing is paid for until then.
    const gap = new Date(END.getTime() + HOUR);
    expect((await getAccountEntitlementById(db, "acct", gap)).plan).toBeNull();
    expect(await shopifyStartingLater(db, "acct", gap)).toMatchObject({ plan: "pro", startsAt: new Date(old.billsFrom!) });
    await expect(choose(["pro", "month"], gap)).rejects.toMatchObject({ message: "Your change to Pro is already scheduled for January 15, 2027." });
    expect((await getAccountEntitlementById(db, "acct", new Date(new Date(old.billsFrom!).getTime() + 1000))).plan).toBe("pro");
    // Any other plan starts, and is charged, that day.
    const sub = await changeTo(["starter", "month"], gap);
    expect(sub.billsFrom).toBe(gap.toISOString());
    expect((await getAccountEntitlementById(db, "acct", gap)).plan).toBe("starter");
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
 * A charge's replacement behaviour is fixed when its page is made, and the merchant can approve the
 * page after another charge has changed the plan.
 */
describe("an old approval page, approved after another charge", () => {
  const T1 = new Date(NOW.getTime() + HOUR);
  const T2 = new Date(NOW.getTime() + 2 * HOUR);
  const days = (n: number) => new Date(T1.getTime() + n * DAY);
  const tierAt = async (at: Date) => (await getAccountEntitlementById(db, "acct", at)).plan;
  const remainders = () => db.select().from(shopifyPlanRemainders);
  const row = async () => (await db.select().from(shopifyInstallations))[0];

  /** Opens a page for `old`, then opens and approves `bought`, then approves the old page. */
  async function approveOld(old: Level, bought: Level) {
    await choose(old, T1);
    const page = shop.store.billing.subscriptions.at(-1)!;
    const paid = await changeTo(bought, T1);
    const paidUntil = new Date(paid.currentPeriodEnd!);
    shop.approveAppSubscription(page.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    return { page, paid, paidUntil };
  }

  /** What Cancel plan does, by way of the read that settles it. */
  async function cancel(at: Date) {
    const { billingSubscriptionId: id } = await row();
    shop.appSubscription(id!)!.status = "CANCELLED";
    await db.update(shopifyInstallations).set({ billingCancelRequestedId: id });
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
    expect((await row()).billingStatus).toBe("none");
  }

  it("Agency monthly opened with no plan, Starter annual bought: Starter for the paid year, Agency only once Shopify bills it", async () => {
    const { page, paidUntil } = await approveOld(["agency", "month"], ["starter", "year"]);
    expect(page.billsFrom).toBe(paidUntil.toISOString());
    for (const n of [1, 25, 100, 300]) expect(await tierAt(days(n)), `day ${n}`).toBe("starter");
    expect(await tierAt(new Date(paidUntil.getTime() + 1000))).toBe("agency");
    expect((await getShopifyAccountPlan(db, "acct", T2))).toMatchObject({ billing: { source: "remainder", plan: "starter" }, changesTo: { plan: "agency", interval: "month", on: paidUntil } });
    await expect(choose(["agency", "month"], T2)).rejects.toMatchObject({ message: "Your change to Agency is already scheduled for December 16, 2027." });
    await expect(choose(["starter", "month"], T2)).rejects.toMatchObject({ message: "Your plan changes to Agency on December 16, 2027. You can choose another plan then." });
  });

  it("cancelling after that keeps the Starter year, not Agency", async () => {
    const { paidUntil } = await approveOld(["agency", "month"], ["starter", "year"]);
    await cancel(new Date(T2.getTime() + HOUR));
    expect(await remainders()).toMatchObject([{ plan: "starter", interval: "year", endsAt: paidUntil }]);
    expect(await tierAt(days(300))).toBe("starter");
    expect(await tierAt(days(366))).toBeNull();
  });

  it("a higher plan chosen while Agency waits behind the Starter year is charged that day", async () => {
    await approveOld(["agency", "month"], ["starter", "year"]);
    const at = new Date(T2.getTime() + HOUR);
    const sub = await changeTo(["pro", "month"], at);
    expect(sub.billsFrom).toBe(at.toISOString());
    expect(await tierAt(days(1))).toBe("pro");
    expect(await remainders()).toEqual([]);
  });

  it("Agency monthly opened on Pro annual, Agency annual bought: Shopify credits the year, so no paid time is kept", async () => {
    await pays(["pro", "year"], YEAR_END);
    const { page } = await approveOld(["agency", "month"], ["agency", "year"]);
    expect(page).toMatchObject({ replacementBehavior: "APPLY_IMMEDIATELY", billsFrom: T2.toISOString() });
    expect(await remainders()).toEqual([]);
    expect(await tierAt(days(1))).toBe("agency");
    await cancel(new Date(T2.getTime() + HOUR));
    expect(await remainders()).toMatchObject([{ plan: "agency", interval: "month", endsAt: new Date(page.currentPeriodEnd!) }]);
  });

  describe("both approved before HUI reads the first", () => {
    const read = (at = T2) => refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
    const statusReads = () => shop.billingCalls("HuiAppSubscriptionStatuses");
    /** Opens a page for each plan, then approves them in this order a minute apart, with no read. */
    async function approveUnread(...levels: Level[]): Promise<FakeAppSubscription[]> {
      const pages: FakeAppSubscription[] = [];
      for (const level of levels) {
        await choose(level, T1);
        pages.push(shop.store.billing.subscriptions.at(-1)!);
      }
      for (const [i, page] of pages.entries()) shop.approveAppSubscription(page.id, new Date(T2.getTime() - (pages.length - i) * 60_000));
      return pages;
    }

    it("Starter annual, then an old Agency monthly page: Starter for the paid year, Agency only once Shopify bills it", async () => {
      await choose(["agency", "month"], T1);
      const agency = shop.store.billing.subscriptions.at(-1)!;
      await choose(["starter", "year"], T1);
      const starter = shop.store.billing.subscriptions.at(-1)!;
      shop.approveAppSubscription(starter.id, new Date(T2.getTime() - 120_000));
      shop.approveAppSubscription(agency.id, new Date(T2.getTime() - 60_000));
      expect(await read()).toBe("active");
      for (const n of [1, 25, 100, 300]) expect(await tierAt(days(n)), `day ${n}`).toBe("starter");
      // Shopify doesn't say when Starter was approved: counted from the latest it can have been, a minute out here.
      const until = new Date(new Date(agency.billsFrom!).getTime() + 60_000);
      expect(await remainders()).toMatchObject([{ plan: "starter", interval: "year", endsAt: until }]);
      expect(await tierAt(new Date(until.getTime() + 1000))).toBe("agency");
      expect(statusReads()).toHaveLength(1);
      await cancel(new Date(T2.getTime() + HOUR));
      expect(await remainders()).toMatchObject([{ plan: "starter", endsAt: until }]);
    });

    it("that status read fails: nothing is stored or given, and the next refresh settles it", async () => {
      await approveUnread(["starter", "year"], ["agency", "month"]);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const before = await row();
      shop.setHook((call, store) => void (call.operation === "HuiAppSubscriptionStatuses" && store.graphqlStatuses.push(503)));
      expect(await read()).toBe("unknown");
      expect(await row()).toMatchObject({ billingStatus: "none", billingSubscriptionId: null, billingCheckedAt: before.billingCheckedAt, billingPendingSubscriptionId: before.billingPendingSubscriptionId });
      expect(await tierAt(days(1))).toBeNull();
      // The log an operator sees each time it fails: the error's name and the store, no subscription id.
      expect(error.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^shopify charge check of earlier charges failed: \\w+ ${SHOP}$`))]]);
      shop.setHook(null);
      expect(await read(new Date(T2.getTime() + 60_000))).toBe("active");
      expect(await tierAt(days(1))).toBe("starter");
    });

    it("a paid plan, a lower page and a higher one: the higher starts now, as through the waiting one, and the paid time stays", async () => {
      await pays(["pro", "month"]);
      const [, up] = await approveUnread(["starter", "month"], ["agency", "month"]);
      await read();
      expect(up.billsFrom).toBe(new Date(T2.getTime() - 60_000).toISOString());
      expect(await tierAt(days(1))).toBe("agency");
    });

    it("a paid year, then two old pages: the middle one was never billed, so it leaves nothing", async () => {
      await pays(["pro", "year"], YEAR_END);
      await approveUnread(["starter", "year"], ["starter", "month"]);
      await read();
      expect(await remainders()).toMatchObject([{ plan: "pro", interval: "year", endsAt: YEAR_END }]);
      expect(await tierAt(days(150))).toBe("pro");
    });

    it("three approved unread, in an order Shopify doesn't tell: no tier in any order it may not bill", async () => {
      for (const order3 of [[0, 1], [1, 0]]) {
        await pays(["starter", "month"]);
        shop.store.billing.subscriptions = [];
        await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null });
        const missed = [["agency", "month"], ["starter", "year"]] as const;
        await approveUnread(...order3.map((i) => missed[i]!), ["pro", "month"]);
        await read(new Date(T2.getTime() + (order3[0]! + 1) * 60_000));
        // Agency may have been waiting behind the Starter year all along, and Pro may wait for it too.
        expect(await tierAt(days(1)), order3.join()).toBe("starter");
        expect(await tierAt(days(364)), order3.join()).toBe("starter");
        expect(await tierAt(days(366)), order3.join()).toBe("pro");
      }
    });

    it("an honest first purchase, and one after a page never approved, is given at the first read", async () => {
      await choose(["pro", "month"], T1);
      shop.approveAppSubscription(shop.store.billing.subscriptions.at(-1)!.id, T2);
      const calls = shop.graphqlCalls().length;
      await read();
      expect(shop.graphqlCalls()).toHaveLength(calls + 1);
      expect(await tierAt(days(1))).toBe("pro");
      await choose(["starter", "month"], T2);
      const at = new Date(T2.getTime() + HOUR);
      await changeTo(["agency", "month"], at);
      expect(statusReads()).toHaveLength(1);
      expect(await tierAt(days(1))).toBe("agency");
      expect(await remainders()).toEqual([]);
    });

    it("a charge HUI saw, or cancelled itself, isn't taken for one it missed", async () => {
      await changeTo(["starter", "year"], T1);
      await cancel(T2);
      const at = new Date(T2.getTime() + HOUR);
      const sub = await changeTo(["agency", "month"], at);
      expect(sub.billsFrom).toBe(at.toISOString());
      expect(await tierAt(days(1))).toBe("agency");
      expect(statusReads()).toEqual([]);

      // Approved, never read, and cancelled by HUI (an account deletion that then stopped).
      await choose(["agency", "year"], at);
      const unread = shop.store.billing.subscriptions.at(-1)!;
      shop.approveAppSubscription(unread.id, at);
      await cancelShopifyChargeById(db, SHOP, unread.id, { prorate: false }, { fetch: shop.fetch, now: at });
      const marked = await db.select().from(shopifyCreatedCharges).where(eq(shopifyCreatedCharges.id, unread.id));
      expect(marked[0].seenActiveAt).not.toBeNull();
    });

    it("a page opened long before the last answer HUI stored can't have been approved since: it isn't asked about", async () => {
      await choose(["starter", "year"], T1);
      const at = days(10);
      await db.update(shopifyInstallations).set({ billingCheckedAt: new Date(at.getTime() - HOUR) });
      await changeTo(["pro", "month"], at);
      expect(statusReads()).toEqual([]);
    });
  });

  describe("the paid cycle ends between the approval and HUI's first read", () => {
    const MIN = 60_000;
    const end = new Date(NOW.getTime() + DAY);
    const before = new Date(end.getTime() - 10 * MIN);
    const after = new Date(end.getTime() + 5 * MIN);
    const read = (at: Date) => refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
    /** Opens a page for `to` and approves it at `at`, with no read. */
    async function approveAt(to: Level, at: Date, opened = at) {
      await choose(to, opened);
      const page = shop.store.billing.subscriptions.at(-1)!;
      shop.approveAppSubscription(page.id, at);
      return page;
    }

    it.each([
      [["agency", "year"], ["starter", "month"]],
      [["agency", "month"], ["starter", "month"]],
      [["pro", "year"], ["starter", "year"]],
      [["starter", "month"], ["agency", "month"]],
      [["starter", "year"], ["agency", "month"]],
    ] as [Level, Level][])("%s to %s approved before the end: the old plan never renewed, so the new one is the plan", async (from, to) => {
      await pays(from, end);
      const page = await approveAt(to, before);
      await read(after);
      expect(new Date(page.billsFrom!).getTime()).toBeLessThanOrEqual(end.getTime());
      expect(await remainders()).toEqual([]);
      for (const n of [1, 20]) expect(await tierAt(new Date(after.getTime() + n * DAY)), `day ${n}`).toBe(to[0]);
      expect(await getShopifyAccountPlan(db, "acct", after)).toMatchObject({ billing: { source: "store", plan: to[0] }, changesTo: null });
    });

    it("Starter annual, then an old Agency monthly page approved before the year ends: Agency from the day Shopify bills it", async () => {
      await choose(["agency", "month"], T1);
      const old = shop.store.billing.subscriptions.at(-1)!;
      const starter = await changeTo(["starter", "year"], T1);
      starter.currentPeriodEnd = end.toISOString();
      await db.update(shopifyInstallations).set({ billingPeriodEnd: end });
      shop.approveAppSubscription(old.id, before);
      expect(old).toMatchObject({ replacementBehavior: "STANDARD", billsFrom: end.toISOString() });
      await read(after);
      expect(await remainders()).toEqual([]);
      expect(await tierAt(after)).toBe("agency");
    });

    it.each([
      [["agency", "year"], ["starter", "month"]],
      [["agency", "month"], ["starter", "month"]],
    ] as [Level, Level][])("%s to %s approved after a renewal HUI hadn't read: the renewed cycle is kept", async (from, to) => {
      await pays(from, end);
      const renewed = new Date(end);
      if (from[1] === "year") renewed.setUTCFullYear(end.getUTCFullYear() + 1);
      else renewed.setTime(end.getTime() + 30 * DAY);
      shop.store.billing.subscriptions[0].currentPeriodEnd = renewed.toISOString();
      const page = await approveAt(to, after);
      await read(new Date(after.getTime() + HOUR));
      expect(page.billsFrom).toBe(renewed.toISOString());
      expect(await remainders()).toMatchObject([{ plan: from[0], interval: from[1], endsAt: renewed }]);
      expect(await tierAt(new Date(renewed.getTime() - 1000))).toBe(from[0]);
      expect(await tierAt(new Date(renewed.getTime() + 1000))).toBe(to[0]);
    });

    it("two pages approved before the end, neither read: the old plan never renewed for the missed one either", async () => {
      await pays(["agency", "year"], end);
      await choose(["starter", "month"], NOW);
      const missed = shop.store.billing.subscriptions.at(-1)!;
      await choose(["pro", "month"], NOW);
      const last = shop.store.billing.subscriptions.at(-1)!;
      shop.approveAppSubscription(missed.id, new Date(before.getTime() - MIN));
      shop.approveAppSubscription(last.id, before);
      await read(after);
      expect(await remainders()).toEqual([]);
      // Pro waits for the Starter charge it replaced, which was never billed.
      const from = new Date(new Date(last.billsFrom!).getTime() + MIN);
      expect((await row()).billingBillsFrom).toEqual(from);
      expect(await tierAt(after)).toBeNull();
      expect(await tierAt(new Date(from.getTime() + 1000))).toBe("pro");
    });

    it("two pages approved after a renewal, neither read: the renewed year is kept", async () => {
      await pays(["agency", "year"], end);
      const renewed = new Date(end);
      renewed.setUTCFullYear(end.getUTCFullYear() + 1);
      shop.store.billing.subscriptions[0].currentPeriodEnd = renewed.toISOString();
      await choose(["starter", "month"], NOW);
      const missed = shop.store.billing.subscriptions.at(-1)!;
      await choose(["pro", "month"], NOW);
      const last = shop.store.billing.subscriptions.at(-1)!;
      shop.approveAppSubscription(missed.id, after);
      shop.approveAppSubscription(last.id, new Date(after.getTime() + MIN));
      await read(new Date(after.getTime() + HOUR));
      expect(await remainders()).toMatchObject([{ plan: "agency", interval: "year", endsAt: renewed }]);
    });

    it("a waiting charge replaced before its first bill leaves nothing, though that day has passed at the read", async () => {
      await pays(["agency", "month"], end);
      await changeTo(["pro", "month"], T1);
      await db.insert(shopifyCreatedCharges).values({ id: "gid://shopify/AppSubscription/900", shopDomain: SHOP, plan: "starter", interval: "month", replacementBehavior: "STANDARD" });
      const c = shopifyChargeFor("starter", "month");
      shop.addAppSubscription({ id: "gid://shopify/AppSubscription/900", name: c.name, amount: c.amount, interval: c.interval, status: "PENDING", replacementBehavior: "STANDARD" });
      shop.approveAppSubscription("gid://shopify/AppSubscription/900", before);
      await read(after);
      expect((await remainders()).filter((r) => r.endsAt > after)).toEqual([]);
      expect(await tierAt(after)).toBe("starter");
    });
  });

  it("the same plan's page approved twice: a later cancel keeps the cycle paid last", async () => {
    await choose(["pro", "month"], T1);
    const old = shop.store.billing.subscriptions.at(-1)!;
    await changeTo(["pro", "month"], T1);
    const at = days(1);
    shop.approveAppSubscription(old.id, at);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: at, planChanged: true });
    await cancel(days(2));
    expect(await remainders()).toMatchObject([{ plan: "pro", endsAt: new Date(old.currentPeriodEnd!) }]);
  });

  const START = [null, ["starter", "month"], ["agency", "month"], ["pro", "year"]] as (Level | null)[];
  const ORDERS = START.flatMap((start) => LEVELS.flatMap((old) => LEVELS.map((bought) => ({ start, old, bought }))));
  it("whatever was opened and bought: never a tier Shopify doesn't bill yet, and never less than a year or month still paid", async () => {
    let tried = 0;
    for (const { start, old, bought } of ORDERS) {
      const what = `${start ? label(start) : "none"}, page ${label(old)}, then ${label(bought)}`;
      if (start) await pays(start, start[1] === "year" ? YEAR_END : END);
      else {
        await db.delete(shopifyPlanRemainders);
        shop.store.billing.subscriptions = [];
        await db.update(shopifyInstallations).set({ billingStatus: "none", billingPlan: null, billingInterval: null, billingPeriodEnd: null, billingSubscriptionId: null, billingBillsFrom: null, billingCheckedAt: NOW, billingAttemptedAt: NOW });
      }
      const opened = await choose(old, T1).catch(() => null);
      const page = shop.store.billing.subscriptions.at(-1);
      if (!opened || (start && same(start, bought))) continue;
      const first = await changeTo(bought, T1);
      const before = { tier: await tierAt(new Date(T2.getTime() - 1000)), end: new Date(first.currentPeriodEnd!), from: new Date(first.billsFrom!) };
      shop.approveAppSubscription(page!.id, T2);
      await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
      tried += 1;
      const startEnd = start ? (start[1] === "year" ? YEAR_END : END) : NOW;
      for (const n of [1, 19, 21, 29, 31, 100, 199, 201, 300]) {
        const at = days(n);
        const billed = [
          ...(start && at < startEnd ? [PLAN_RANK[start[0]]] : []),
          ...(before.from <= T1 && at < before.end ? [PLAN_RANK[bought[0]]] : []),
          ...(new Date(page!.billsFrom!) <= at ? [PLAN_RANK[old[0]]] : []),
        ];
        const tier = await tierAt(at);
        const has = tier ? PLAN_RANK[tier] : 0;
        expect(has, `${what}, day ${n}`).toBeLessThanOrEqual(Math.max(0, ...billed));
        // Deferred: what was paid before stays to its end.
        if (new Date(page!.billsFrom!) > T2 && before.from <= T1 && at < before.end) expect(has, `${what}, day ${n}: paid`).toBeGreaterThanOrEqual(PLAN_RANK[bought[0]]);
        if (new Date(page!.billsFrom!) <= at) expect(has, `${what}, day ${n}: billed`).toBeGreaterThanOrEqual(PLAN_RANK[old[0]]);
      }
    }
    expect(tried).toBeGreaterThan(60);
  }, 240_000);

  it("once Shopify begins to bill the plan, the next read applies its site limit", async () => {
    await pays(["starter", "month"], new Date(Date.now() + 10 * DAY));
    await db.insert(sites).values({ accountId: "acct", url: "https://b.example/", domain: "b.example" });
    const ago = (ms: number) => new Date(Date.now() - ms);
    await db.update(shopifyInstallations).set({ billingBillsFrom: ago(HOUR), billingCheckedAt: ago(2 * HOUR), billingAttemptedAt: ago(2 * HOUR) });
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, planChanged: true });
    expect((await db.select().from(sites)).filter((s) => s.pausedAt).map((s) => s.domain)).toEqual(["b.example"]);
  });

  it("a charge HUI has no record of, approved over a paid plan: that plan to its end, the new one from then", async () => {
    await pays(["starter", "year"], YEAR_END);
    const c = shopifyChargeFor("agency", "month");
    const sub = shop.addAppSubscription({ name: c.name, amount: c.amount, interval: c.interval, status: "PENDING" });
    shop.approveAppSubscription(sub.id, T2);
    await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: T2, planChanged: true });
    expect(await tierAt(days(100))).toBe("starter");
    expect(await tierAt(new Date(YEAR_END.getTime() + 1000))).toBe("agency");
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

  it("two lower plans' pages approved at the end of each paid cycle (R28): the second is the plan only from its first bill", async () => {
    let hoarded = 0;
    await live(async (day, at) => {
      if (day === 0) return void (await changeTo(["agency", "month"], at));
      if (day % 60 !== 25) return;
      const pages: FakeAppSubscription[] = [];
      for (const level of [["starter", "month"], ["pro", "month"]] as const) {
        const opened = await choose(level, at).catch(() => null);
        if (opened) pages.push(shop.store.billing.subscriptions.at(-1)!);
      }
      for (const [i, page] of pages.entries()) {
        const then = new Date(at.getTime() + (i + 1) * 60_000);
        shop.approveAppSubscription(page.id, then);
        await refreshShopifyBilling(db, SHOP, { fetch: shop.fetch, now: then, planChanged: true });
      }
      if (pages.length === 2) hoarded += 1;
    });
    expect(hoarded).toBeGreaterThan(0);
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
