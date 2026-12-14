import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { subscriptions, user } from "@/lib/db/schema";
import { ACCESS_STATUSES, getAccountEntitlement, getAccountEntitlementById, getPaidState, hasPaidAccess, latestSubscription } from "@/lib/billing/entitlement";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../../helpers/db";

const saved = process.env.HUI_BETA_EMAILS;
let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  process.env.HUI_BETA_EMAILS = "beta@x.com, unv@x.com";
  await db.insert(user).values([
    { id: "beta", name: "Beta", email: "beta@x.com", emailVerified: true },
    { id: "plain", name: "Plain", email: "plain@x.com", emailVerified: true },
    { id: "unv", name: "Unv", email: "unv@x.com", emailVerified: false },
  ]);
});
afterEach(() => {
  if (saved === undefined) delete process.env.HUI_BETA_EMAILS;
  else process.env.HUI_BETA_EMAILS = saved;
});

async function sub(id: string, accountId: string, status: string, plan: PlanId, updatedAt = new Date(), interval: Interval = "month") {
  await db.insert(subscriptions).values({ id, accountId, status, plan, interval, updatedAt });
}

describe("getAccountEntitlementById", () => {
  it("no subscription and non-beta is none", async () => {
    const e = await getAccountEntitlementById(db, "plain");
    expect(e).toEqual({ source: "none", plan: null, status: null, siteLimit: 0, articlesPerSite: 0, canManageBilling: false });
    expect(hasPaidAccess(e)).toBe(false);
  });
  it("unknown user is none", async () => {
    expect((await getAccountEntitlementById(db, "nobody")).source).toBe("none");
  });
  it("past_due pro keeps access with 5 sites", async () => {
    await sub("s1", "plain", "past_due", "pro");
    const e = await getAccountEntitlementById(db, "plain");
    expect(e).toMatchObject({ source: "subscription", plan: "pro", status: "past_due", siteLimit: 5, articlesPerSite: 20, canManageBilling: true });
    expect(hasPaidAccess(e)).toBe(true);
  });
  it("canceled starter with a beta email falls back to beta", async () => {
    await sub("s1", "beta", "canceled", "starter");
    expect(await getAccountEntitlementById(db, "beta")).toEqual({ source: "beta", plan: "agency", status: null, siteLimit: 10, articlesPerSite: 30, canManageBilling: false });
  });
  it("a live subscription wins over beta", async () => {
    await sub("s1", "beta", "active", "starter");
    expect(await getAccountEntitlementById(db, "beta")).toMatchObject({ source: "subscription", plan: "starter", siteLimit: 1 });
  });
  it("active agency has no site limit", async () => {
    await sub("s1", "plain", "active", "agency");
    expect(await getAccountEntitlementById(db, "plain")).toMatchObject({ source: "subscription", plan: "agency", siteLimit: null, articlesPerSite: 30 });
  });
  it("unverified beta email is none", async () => {
    expect((await getAccountEntitlementById(db, "unv")).source).toBe("none");
  });
  it("several rows: the latest access-status row wins", async () => {
    await sub("old", "plain", "active", "starter", new Date("2026-01-01"));
    await sub("new", "plain", "trialing", "pro", new Date("2026-06-01"));
    await sub("newer-dead", "plain", "canceled", "agency", new Date("2026-12-01"));
    expect(await getAccountEntitlementById(db, "plain")).toMatchObject({ plan: "pro", status: "trialing" });
  });
  it("only non-access statuses is none", async () => {
    for (const [i, s] of ["unpaid", "incomplete", "incomplete_expired", "paused", "canceled"].entries()) await sub(`x${i}`, "plain", s, "pro");
    expect((await getAccountEntitlementById(db, "plain")).source).toBe("none");
  });
});

describe("getAccountEntitlement", () => {
  it("takes the user directly", async () => {
    expect((await getAccountEntitlement(db, { id: "beta", email: "beta@x.com", emailVerified: true })).source).toBe("beta");
    expect((await getAccountEntitlement(db, { id: "beta", email: "beta@x.com", emailVerified: false })).source).toBe("none");
  });
  it("ACCESS_STATUSES", () => {
    expect([...ACCESS_STATUSES]).toEqual(["active", "trialing", "past_due"]);
  });
});

describe("getPaidState", () => {
  const plain = { id: "plain", email: "plain@x.com", emailVerified: true };
  it("a canceled plan is inactive (Reactivate)", async () => {
    await sub("s1", "plain", "canceled", "pro");
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: true });
  });
  it.each(["incomplete", "incomplete_expired"])("an abandoned or processing first payment (%s) is not inactive", async (status) => {
    await sub("s1", "plain", status, "pro");
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: false });
    expect(await latestSubscription(db, "plain")).toBeNull();
  });
  it("an older canceled plan still counts after a newer incomplete one", async () => {
    await sub("s1", "plain", "canceled", "pro", new Date("2026-01-01"));
    await sub("s2", "plain", "incomplete_expired", "pro", new Date("2026-06-01"));
    expect(await getPaidState(db, plain)).toEqual({ paid: false, inactive: true });
  });
});
