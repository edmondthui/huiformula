import { asc, eq, isNotNull, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions, user } from "@/lib/db/schema";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { enforceSiteLimit, sweepAgencyExtraSites, syncAgencyExtraSites } from "@/lib/billing/site-limit";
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

  it("works inside a caller's transaction (the webhook passes one)", async () => {
    await setSub("starter");
    await addSites(3);
    const r = await db.transaction(async (tx) => enforceSiteLimit(tx as unknown as Db, "acct"));
    expect(r.paused).toHaveLength(2);
  });
});

describe("syncAgencyExtraSites", () => {
  it("adds the extra-site item (prorated, matching interval) when an agency account goes over 10", async () => {
    await setSub("agency", "active", "year");
    await addSites(11);
    const f = fakeStripeSubscription("sub_1", "hui_agency_annual");
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.create).toHaveBeenCalledWith(
      { subscription: "sub_1", price: "price_hui_agency_extra_site_annual", quantity: 1, proration_behavior: "create_prorations" },
    );
    expect(f.extraSites()).toBe(1);
  });

  it("updates an existing item's quantity, counting only unpaused sites", async () => {
    await setSub("agency");
    await addSites(13);
    await addSites(2, "acct", { domain: "paused.com", pausedAt: new Date() });
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 1);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.update).toHaveBeenCalledWith("si_extra0", { quantity: 3, proration_behavior: "create_prorations" });
    expect(f.extraSites()).toBe(3);
  });

  it("deletes the item when the quantity becomes 0", async () => {
    await setSub("agency");
    await addSites(10);
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly", 2);
    await syncAgencyExtraSites(db, "acct", { stripe: f.stripe });
    expect(f.api.subscriptionItems.del).toHaveBeenCalledWith("si_extra0", { proration_behavior: "create_prorations" });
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
    expect(f.api.subscriptionItems.del).toHaveBeenCalledWith("si_extra0", { proration_behavior: "create_prorations" });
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
    expect(await sweepAgencyExtraSites(db, { stripe: f.stripe })).toEqual({ synced: 1, failed: 0 });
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
    expect(r).toEqual({ synced: 1, failed: 1 });
    expect(f.extraSites()).toBe(2);
    expect(err).toHaveBeenCalledWith(expect.any(String), "StripeInvalidRequestError");
    err.mockRestore();
  });
});
