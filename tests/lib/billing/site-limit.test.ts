import { asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, sweepAgencyExtraSites, syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { fakeStripeSubscription } from "../../helpers/fake-stripe";
import { createTestDb } from "../../helpers/db";

const T0 = new Date("2026-01-01T00:00:00Z").getTime();
const saved = process.env.HUI_BETA_EMAILS;
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  process.env.HUI_BETA_EMAILS = "beta@x.com";
  await db.insert(user).values([
    { id: "acct", name: "A", email: "a@x.com", emailVerified: true },
    { id: "beta", name: "B", email: "beta@x.com", emailVerified: true },
  ]);
});
afterEach(() => {
  if (saved === undefined) delete process.env.HUI_BETA_EMAILS;
  else process.env.HUI_BETA_EMAILS = saved;
});

async function setSub(plan: PlanId, status = "active", interval: Interval = "month", accountId = "acct", id = "sub_1") {
  await db
    .insert(subscriptions)
    .values({ id, accountId, status, plan, interval })
    .onConflictDoUpdate({ target: subscriptions.id, set: { plan, status, interval, updatedAt: new Date() } });
}

/** `n` sites created one minute apart (site0 oldest). */
async function addSites(n: number, accountId = "acct", over: Partial<typeof sites.$inferInsert> = {}) {
  const rows = Array.from({ length: n }, (_, i) => ({ accountId, url: `https://site${i}.com`, domain: `site${i}.com`, createdAt: new Date(T0 + i * 60_000), ...over }));
  return db.insert(sites).values(rows).returning();
}

const pausedDomains = async () =>
  (await db.select({ d: sites.domain }).from(sites).where(isNotNull(sites.pausedAt)).orderBy(asc(sites.createdAt))).map((r) => r.d);

describe("enforceSiteLimit", () => {
  it("agency -> pro with 18 sites pauses the 13 newest (none deleted, dailyEnabled untouched); back to agency resumes them", async () => {
    await setSub("agency");
    const all = await addSites(18, "acct", { dailyEnabled: true });
    expect(await enforceSiteLimit(db, "acct")).toEqual({ paused: [], resumed: [] });

    await setSub("pro");
    const down = await enforceSiteLimit(db, "acct");
    expect(down.paused).toHaveLength(13);
    expect(new Set(down.paused)).toEqual(new Set(all.slice(5).map((s) => s.id)));
    expect(down.resumed).toEqual([]);
    expect(await pausedDomains()).toEqual(all.slice(5).map((s) => s.domain));
    expect(await db.select().from(sites)).toHaveLength(18);
    expect((await db.select().from(sites).where(eq(sites.dailyEnabled, true))).length).toBe(18);
    // Idempotent: running again changes nothing.
    expect(await enforceSiteLimit(db, "acct")).toEqual({ paused: [], resumed: [] });

    await setSub("agency");
    const up = await enforceSiteLimit(db, "acct");
    expect(up.paused).toEqual([]);
    expect(new Set(up.resumed)).toEqual(new Set(down.paused));
    expect(await pausedDomains()).toEqual([]);
  });

  it("pro -> starter keeps only the oldest site; ties on createdAt break by id", async () => {
    await setSub("pro");
    const same = await addSites(3, "acct", { createdAt: new Date(T0) });
    await setSub("starter");
    const r = await enforceSiteLimit(db, "acct");
    const keep = [...same].sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    expect(r.paused).toHaveLength(2);
    expect(r.paused).not.toContain(keep.id);
    const [active] = await db.select().from(sites).where(isNull(sites.pausedAt));
    expect(active.id).toBe(keep.id);
  });

  it("starter -> pro resumes paused sites that fit again, oldest first", async () => {
    await setSub("starter");
    const all = await addSites(8);
    await enforceSiteLimit(db, "acct");
    expect(await pausedDomains()).toHaveLength(7);
    await setSub("pro");
    const r = await enforceSiteLimit(db, "acct");
    expect(new Set(r.resumed)).toEqual(new Set(all.slice(1, 5).map((s) => s.id)));
    expect(await pausedDomains()).toEqual(all.slice(5).map((s) => s.domain));
  });

  it("no plan pauses nothing (and resumes nothing)", async () => {
    await setSub("pro", "canceled");
    await addSites(8);
    expect(await enforceSiteLimit(db, "acct")).toEqual({ paused: [], resumed: [] });
    expect(await pausedDomains()).toEqual([]);
  });

  it("beta accounts keep 10 active sites", async () => {
    const all = await addSites(12, "beta");
    const r = await enforceSiteLimit(db, "beta");
    expect(new Set(r.paused)).toEqual(new Set(all.slice(10).map((s) => s.id)));
  });

  it("only touches the given account's sites", async () => {
    await setSub("starter");
    await addSites(3, "other");
    await addSites(2);
    await enforceSiteLimit(db, "acct");
    expect((await db.select().from(sites).where(eq(sites.accountId, "other"))).every((s) => s.pausedAt === null)).toBe(true);
  });

  it("stamps paused_at from the database clock: every site paused in one transaction shares the transaction's now()", async () => {
    await setSub("starter");
    await addSites(4);
    const stats = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      await enforceSiteLimit(t, "acct");
      const [row] = await t
        .select({ n: sql<number>`count(*)::int`, distinct: sql<number>`count(distinct ${sites.pausedAt})::int`, allNow: sql<boolean>`bool_and(${sites.pausedAt} = now())` })
        .from(sites)
        .where(isNotNull(sites.pausedAt));
      return row;
    });
    expect(stats).toEqual({ n: 3, distinct: 1, allNow: true });
  });

  it("works inside a caller's transaction (the webhook passes one)", async () => {
    await setSub("starter");
    await addSites(3);
    const r = await db.transaction(async (tx) => enforceSiteLimit(tx as unknown as Db, "acct"));
    expect(r.paused).toHaveLength(2);
  });
});

describe("syncAgencyExtraSites", () => {
  it("adds the extra-site item (charged now, prorated, matching interval) when an agency account goes over 10", async () => {
    await setSub("agency", "active", "year");
    await addSites(11);
    const f = fakeStripeSubscription("sub_1", "hui_agency_annual");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.create).toHaveBeenCalledWith(
      { subscription: "sub_1", price: "price_hui_agency_extra_site_annual", quantity: 1, proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" },
      IN_LOCK_STRIPE_OPTIONS,
    );
    expect(f.extraSites()).toBe(1);
  });

  it("updates an existing item's quantity, counting only unpaused sites (an increase is charged now)", async () => {
    await setSub("agency");
    await addSites(13);
    await addSites(2, "acct", { domain: "paused.com", pausedAt: new Date() });
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.update).toHaveBeenCalledWith("si_extra0", { quantity: 3, proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.extraSites()).toBe(3);
  });

  it("a decrease is a credit on the next invoice (create_prorations), not an invoice now", async () => {
    await setSub("agency", "active", "year");
    await addSites(13);
    const f = fakeStripeSubscription("sub_1", "hui_agency_annual", 5);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.update).toHaveBeenCalledWith("si_extra0", { quantity: 3, proration_behavior: "create_prorations" }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.extraSites()).toBe(3);
  });

  it("an extra-site item on an old price without the lookup key still counts (mapped through its product)", async () => {
    await setSub("agency");
    await addSites(12);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    f.items.push({
      id: "si_legacy",
      price: { id: "price_old_extra", lookup_key: null, recurring: { interval: "month" }, product: { id: "prod_extra", metadata: { hui_product: "agency_extra_site" } } },
      quantity: 2,
    } as never);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", { expand: ["items.data.price.product"] }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.api.subscriptionItems.create).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.update).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.del).not.toHaveBeenCalled();
  });

  it("writes nothing while a paid plan change is pending (a write would discard it)", async () => {
    await setSub("agency");
    await addSites(13);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    const plain = f.api.subscriptions.retrieve.getMockImplementation()!;
    f.api.subscriptions.retrieve.mockImplementation(async (id: string) => ({ ...(await plain(id)), pending_update: { expires_at: 1 } }) as never);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.update).not.toHaveBeenCalled();
    expect(f.extraSites()).toBe(1);
  });

  it("deletes the item when the quantity becomes 0", async () => {
    await setSub("agency");
    await addSites(10);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 2);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.del).toHaveBeenCalledWith("si_extra0", { proration_behavior: "create_prorations" }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.extraSites()).toBe(0);
  });

  it("makes no write when Stripe already matches", async () => {
    await setSub("agency");
    await addSites(12);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 2);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.update).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.create).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.del).not.toHaveBeenCalled();
  });

  it("is a no-op for non-agency, beta and lapsed accounts (no Stripe call)", async () => {
    const f = fakeStripeSubscription("sub_1", "hui_pro_monthly");
    await setSub("pro");
    await addSites(12);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    await addSites(12, "beta");
    await syncAgencyExtraSites(db, "beta", { stripe: f.stripe });
    await setSub("agency", "canceled");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("passes the bounded in-lock options (5 s, no retries) on every Stripe call", async () => {
    await setSub("agency");
    await addSites(12);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    const calls = [f.api.subscriptions.retrieve, f.api.prices.list, f.api.subscriptionItems.create].flatMap((m) => m.mock.calls as unknown[][]);
    expect(calls).toHaveLength(3);
    for (const args of calls) expect(args.at(-1)).toEqual(IN_LOCK_STRIPE_OPTIONS);
  });

  const extraItem = (id: string, interval: "monthly" | "annual", quantity: number) => ({
    id,
    price: { id: `price_hui_agency_extra_site_${interval}`, lookup_key: `hui_agency_extra_site_${interval}` },
    quantity,
  });
  const extraItems = (f: ReturnType<typeof fakeStripeSubscription>) => f.items.filter((i) => i.price.lookup_key.startsWith("hui_agency_extra_site_"));

  it("two extra-site items (a duplicate): keeps one with the right quantity, deletes the other", async () => {
    await setSub("agency");
    await addSites(13);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    f.items.push(extraItem("si_dup", "monthly", 4));
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(extraItems(f)).toEqual([expect.objectContaining({ id: "si_extra0", quantity: 3 })]);
    expect(f.api.subscriptionItems.del).toHaveBeenCalledWith("si_dup", { proration_behavior: "create_prorations" }, IN_LOCK_STRIPE_OPTIONS);
  });

  it("extra-site items on both intervals: the one off the base interval is deleted", async () => {
    await setSub("agency", "active", "year");
    await addSites(12);
    const f = fakeStripeSubscription("sub_1", "hui_agency_annual");
    f.items.push(extraItem("si_m", "monthly", 2), extraItem("si_y", "annual", 5));
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(extraItems(f)).toEqual([expect.objectContaining({ id: "si_y", quantity: 2, price: expect.objectContaining({ lookup_key: "hui_agency_extra_site_annual" }) })]);
  });

  it("only a wrong-interval extra-site item: deleted first, then the right one created", async () => {
    await setSub("agency", "active", "year");
    await addSites(11);
    const f = fakeStripeSubscription("sub_1", "hui_agency_annual");
    f.items.push(extraItem("si_m", "monthly", 1));
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(extraItems(f)).toEqual([expect.objectContaining({ quantity: 1, price: expect.objectContaining({ lookup_key: "hui_agency_extra_site_annual" }) })]);
    expect(f.api.subscriptionItems.del.mock.invocationCallOrder[0]).toBeLessThan(f.api.subscriptionItems.create.mock.invocationCallOrder[0]);
  });

  it("several extra-site items and a quantity of 0: all are deleted", async () => {
    await setSub("agency");
    await addSites(9);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    f.items.push(extraItem("si_dup", "monthly", 1));
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(extraItems(f)).toEqual([]);
  });

  it("concurrent syncs converge on the final count (per-account lock: no stale quantity wins)", async () => {
    await setSub("agency");
    await addSites(12);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    await Promise.all([
      syncAgencyExtraSites(db, "acct", { stripe: f.stripe }),
      syncAgencyExtraSites(db, "acct", { stripe: f.stripe }),
      syncAgencyExtraSites(db, "acct", { stripe: f.stripe }),
    ]);
    expect(f.extraSites()).toBe(2);
    expect(f.items.filter((i) => i.price.lookup_key.startsWith("hui_agency_extra_site_"))).toHaveLength(1);
  });
});

describe("syncAgencyExtraSites after leaving Agency", () => {
  const withExtras = (n: number) => db.update(subscriptions).set({ extraSites: n }).where(eq(subscriptions.id, "sub_1"));

  it("a pro subscription still carrying an extra-site item gets it deleted (prorated)", async () => {
    await setSub("pro");
    await withExtras(3);
    await addSites(5);
    const f = fakeStripeSubscription("sub_1", "hui_pro_monthly", 3);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.del).toHaveBeenCalledWith("si_extra0", { proration_behavior: "create_prorations" }, IN_LOCK_STRIPE_OPTIONS);
    expect(f.extraSites()).toBe(0);
    expect(f.api.subscriptionItems.create).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.update).not.toHaveBeenCalled();
  });

  it("a pro subscription without one makes no Stripe write", async () => {
    await setSub("pro");
    await addSites(5);
    const f = fakeStripeSubscription("sub_1", "hui_pro_monthly");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    // Mirror says no extras, so Stripe is not even read.
    expect(f.api.subscriptions.retrieve).not.toHaveBeenCalled();
    await withExtras(1); // stale mirror: Stripe has no item after all
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptions.retrieve).toHaveBeenCalledTimes(1);
    expect(f.api.subscriptionItems.del).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.create).not.toHaveBeenCalled();
    expect(f.api.subscriptionItems.update).not.toHaveBeenCalled();
  });
});

describe("sweepAgencyExtraSites", () => {
  it("also covers non-agency accounts whose mirror still shows extra sites", async () => {
    await setSub("pro");
    await db.update(subscriptions).set({ extraSites: 2 }).where(eq(subscriptions.id, "sub_1"));
    await setSub("starter", "active", "month", "beta", "sub_9");
    const f = fakeStripeSubscription("sub_1", "hui_pro_annual", 2);
    expect(await sweepAgencyExtraSites(db, { stripe: f.stripe })).toEqual({ synced: 1, failed: 0, deferred: 0 });
    expect(f.extraSites()).toBe(0);
  });

  it("syncs every agency account and isolates one account's Stripe failure", async () => {
    await db.insert(user).values({ id: "acct2", name: "C", email: "c@x.com", emailVerified: true });
    await setSub("agency", "active", "month", "acct", "sub_1");
    await setSub("agency", "past_due", "month", "acct2", "sub_2");
    await setSub("pro", "active", "month", "beta", "sub_3");
    await addSites(11);
    await addSites(12, "acct2");
    const f = fakeStripeSubscription("sub_2", "hui_agency_monthly");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await sweepAgencyExtraSites(db, { stripe: f.stripe });
    expect(r).toEqual({ synced: 1, failed: 1, deferred: 0 });
    expect(f.extraSites()).toBe(2);
    expect(err).toHaveBeenCalledWith(expect.any(String), "StripeInvalidRequestError");
    err.mockRestore();
  });
});

describe("sweepAgencyExtraSites: time budget and order", () => {
  const DAY = 86_400_000;
  /** Multi-subscription Stripe fake: each `sub_<account>` has only an Agency monthly base item. `onRetrieve` runs before each read. */
  function fakeStripeMany(onRetrieve: () => void = () => {}) {
    const retrieved: string[] = [];
    const api = {
      subscriptions: {
        retrieve: vi.fn(async (id: string) => {
          onRetrieve();
          retrieved.push(id);
          return { id, items: { data: [{ id: `si_${id}`, price: { id: "price_hui_agency_monthly", lookup_key: "hui_agency_monthly" }, quantity: 1 }] } };
        }),
      },
      prices: { list: vi.fn(async (p: { lookup_keys: string[] }) => ({ data: p.lookup_keys.map((k) => ({ id: `price_${k}`, lookup_key: k })) })) },
      subscriptionItems: { create: vi.fn(async () => ({})), update: vi.fn(async () => ({})), del: vi.fn(async () => ({})) },
    };
    return { stripe: api as unknown as import("stripe").default, api, retrieved };
  }
  async function agencyAccounts(ids: string[]) {
    await db.insert(user).values(ids.map((id) => ({ id, name: id, email: `${id}@x.com`, emailVerified: true })));
    for (const id of ids) await setSub("agency", "active", "month", id, `sub_${id}`);
  }

  it("stops starting new accounts once the budget is spent, and logs done and deferred counts", async () => {
    await agencyAccounts(["a1", "a2", "a3", "a4"]);
    let t = 10 * DAY;
    const f = fakeStripeMany(() => (t += 25_000));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await sweepAgencyExtraSites(db, { stripe: f.stripe }, { budgetMs: 60_000, now: () => t });
    expect(r).toEqual({ synced: 3, failed: 0, deferred: 1 });
    expect(f.retrieved).toHaveLength(3);
    expect(log.mock.calls.flat().join(" ")).toMatch(/3 synced, 0 failed, 1 deferred/);
    log.mockRestore();
  });

  it("the default budget is 60 s", async () => {
    await agencyAccounts(["a1", "a2"]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const [step, expected] of [[59_999, { synced: 2, failed: 0, deferred: 0 }], [60_000, { synced: 1, failed: 0, deferred: 1 }]] as const) {
      let t = 10 * DAY;
      const f = fakeStripeMany(() => (t += step));
      expect(await sweepAgencyExtraSites(db, { stripe: f.stripe }, { now: () => t })).toEqual(expected);
    }
    log.mockRestore();
  });

  it("accounts whose mirror disagrees with their active sites go first", async () => {
    await agencyAccounts(["a1", "a2", "a3"]);
    await addSites(11, "a3"); // 1 extra site due, mirror says 0
    const f = fakeStripeMany();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const day of [0, 1, 2]) {
      f.retrieved.length = 0;
      await sweepAgencyExtraSites(db, { stripe: f.stripe }, { now: () => day * DAY });
      expect(f.retrieved[0]).toBe("sub_a3");
    }
    log.mockRestore();
  });

  it("the rest rotate one place per night, so every account is reached even when the budget fits only one", async () => {
    await agencyAccounts(["a1", "a2", "a3"]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const reached = new Set<string>();
    for (const day of [100, 101, 102]) {
      let t = day * DAY;
      const f = fakeStripeMany(() => (t += 60_000));
      const r = await sweepAgencyExtraSites(db, { stripe: f.stripe }, { now: () => t });
      expect(r).toEqual({ synced: 1, failed: 0, deferred: 2 });
      reached.add(f.retrieved[0]!);
    }
    expect(reached).toEqual(new Set(["sub_a1", "sub_a2", "sub_a3"]));
    log.mockRestore();
  });
});

describe("every site counts, the Shopify-linked ones included", () => {
  const SHOP = "hui-dev-test.myshopify.com";

  /** Links `siteId` to the store; `plan` set = the store's HUI charge is active at that tier. */
  async function linkStore(siteId: string, plan: PlanId | null) {
    await db.insert(shopifyInstallations).values({
      shopDomain: SHOP,
      shopGid: "gid://shopify/Shop/1",
      appId: "id",
      status: "active",
      installedAt: new Date(T0),
      billingStatus: plan ? "active" : "none",
      billingPlan: plan,
      billingInterval: plan ? "month" : null,
    });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
  }
  const setStorePlan = (plan: PlanId | null) =>
    db.update(shopifyInstallations).set({ billingStatus: plan ? "active" : "none", billingPlan: plan }).where(eq(shopifyInstallations.shopDomain, SHOP));

  it("a Shopify-linked site counts toward the Stripe plan's site limit", async () => {
    await setSub("starter");
    const all = await addSites(3);
    await linkStore(all[0].id, null);
    const r = await enforceSiteLimit(db, "acct");
    expect(new Set(r.paused)).toEqual(new Set([all[1].id, all[2].id]));
    expect(await pausedDomains()).toEqual(["site1.com", "site2.com"]);
  });

  it("a site paused for the limit resumes when its store's plan becomes active", async () => {
    await setSub("starter");
    const all = await addSites(3);
    await linkStore(all[0].id, null);
    await enforceSiteLimit(db, "acct");
    await setStorePlan("pro");
    const r = await enforceSiteLimit(db, "acct");
    expect(new Set(r.resumed)).toEqual(new Set([all[1].id, all[2].id]));
    expect(await pausedDomains()).toEqual([]);
  });

  it("a downgrade pauses the newest sites and an upgrade resumes them", async () => {
    const all = await addSites(7);
    await linkStore(all[0].id, "pro");
    await enforceSiteLimit(db, "acct");
    expect(await pausedDomains()).toEqual(["site5.com", "site6.com"]);

    await setStorePlan("starter");
    await enforceSiteLimit(db, "acct");
    expect(await pausedDomains()).toEqual(all.slice(1).map((s) => s.domain));

    await setStorePlan("agency");
    const up = await enforceSiteLimit(db, "acct");
    expect(new Set(up.resumed)).toEqual(new Set(all.slice(1).map((s) => s.id)));
    expect(await pausedDomains()).toEqual([]);
    expect(await db.select().from(sites)).toHaveLength(7);
  });

  it("losing the Shopify plan pauses nothing", async () => {
    const all = await addSites(3);
    await linkStore(all[0].id, "pro");
    await setStorePlan(null);
    expect(await enforceSiteLimit(db, "acct")).toEqual({ paused: [], resumed: [] });
    expect(await pausedDomains()).toEqual([]);
  });

  it("an account billed by Shopify Agency makes no Stripe call, and stops at 10 sites", async () => {
    const all = await addSites(12);
    await linkStore(all[0].id, "agency");
    await enforceSiteLimit(db, "acct");
    expect(await pausedDomains()).toEqual(["site10.com", "site11.com"]);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await sweepAgencyExtraSites(db, { stripe: f.stripe }, { now: () => T0 });
    log.mockRestore();
    expect(f.api.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("Stripe Agency and Shopify Agency both live: no site pauses, and the store's site counts toward the extra-site quantity", async () => {
    await setSub("agency");
    const all = await addSites(12);
    await linkStore(all[0].id, "agency");
    expect(await enforceSiteLimit(db, "acct")).toEqual({ paused: [], resumed: [] });
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.extraSites()).toBe(2);
  });
});
