import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { settleBillingOverlap, sweepBillingOverlaps } from "@/lib/billing/overlap";
import type { PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../../helpers/db";

const SHOP = "hui-dev-test.myshopify.com";
const PERIOD_END = new Date("2099-03-05T12:00:00Z");

let db: Db;
let update: ReturnType<typeof vi.fn>;
let alert: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
let deps: { stripe: Stripe; alert: (text: string) => Promise<void> };

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values([
    { id: "acct", name: "Acct", email: "acct@x.com", emailVerified: true },
    { id: "other", name: "Other", email: "other@x.com", emailVerified: true },
  ]);
  update = vi.fn(async (id: string, params: { cancel_at_period_end: boolean }) => ({ id, cancel_at_period_end: params.cancel_at_period_end, cancel_at: null }));
  alert = vi.fn(async () => {});
  deps = { stripe: { subscriptions: { update } } as unknown as Stripe, alert };
});

async function stripePlan(accountId: string, plan: PlanId, opts: { id?: string; cancelAtPeriodEnd?: boolean; cancelAt?: Date | null } = {}) {
  await db.insert(subscriptions).values({
    id: opts.id ?? `sub_${accountId}`,
    accountId,
    status: "active",
    plan,
    interval: "month",
    currentPeriodEnd: PERIOD_END,
    cancelAtPeriodEnd: opts.cancelAtPeriodEnd ?? false,
    cancelAt: opts.cancelAt ?? null,
  });
}

async function shopifyPlan(accountId: string, plan: PlanId, opts: { shop?: string; test?: boolean } = {}) {
  const shop = opts.shop ?? SHOP;
  const [site] = await db.insert(sites).values({ accountId, url: `https://${shop}/`, domain: `${shop}.example` }).returning();
  await db.insert(shopifyInstallations).values({
    shopDomain: shop,
    appId: "fake",
    status: "active",
    installedAt: new Date("2026-01-01T00:00:00Z"),
    billingPlan: plan,
    billingStatus: "active",
    billingInterval: "month",
    billingTest: opts.test ?? false,
  });
  await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: shop, secretEnc: "", capabilities: [] });
}

const markers = async () => (await db.select().from(stripeEvents)).map((r) => r.id).filter((id) => id.startsWith("hui_alert:shopify_overlap:"));
const mirror = async (id = "sub_acct") => (await db.select().from(subscriptions).where(eq(subscriptions.id, id)))[0];

describe("settleBillingOverlap", () => {
  it("schedules the Stripe plan to end when the Shopify tier is the same or higher", async () => {
    await stripePlan("acct", "pro");
    await shopifyPlan("acct", "pro");
    await stripePlan("other", "starter");
    await shopifyPlan("other", "agency", { shop: "other.myshopify.com" });

    expect(await settleBillingOverlap(db, "acct", deps)).toBe("scheduled");
    expect(await settleBillingOverlap(db, "other", deps)).toBe("scheduled");
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenNthCalledWith(1, "sub_acct", { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS);
    expect(update).toHaveBeenNthCalledWith(2, "sub_other", { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS);
    expect((await mirror()).cancelAtPeriodEnd).toBe(true);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert.mock.calls[0][0]).toContain("acct");
    expect(alert.mock.calls[0][0]).toContain("Pro");
    expect(alert.mock.calls[0][0]).toContain("2099-03-05");
    expect(await markers()).toEqual(expect.arrayContaining(["hui_alert:shopify_overlap:sub_acct", "hui_alert:shopify_overlap:sub_other"]));

    // Once scheduled, a second pass changes nothing and alerts nobody.
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");
    expect(update).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it("keeps a higher Stripe plan and alerts once", async () => {
    await stripePlan("acct", "agency");
    await shopifyPlan("acct", "starter");
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("kept");
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("kept");
    expect(update).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain("Agency");
    expect(alert.mock.calls[0][0]).toContain("Starter");
    expect(await markers()).toEqual(["hui_alert:shopify_overlap:sub_acct"]);
    expect((await mirror()).cancelAtPeriodEnd).toBe(false);
  });

  it("a failed alert releases its marker so the next pass sends it", async () => {
    await stripePlan("acct", "agency");
    await shopifyPlan("acct", "starter");
    alert.mockRejectedValueOnce(new Error("send failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("kept");
    expect(await markers()).toEqual([]);
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("kept");
    expect(alert).toHaveBeenCalledTimes(2);
    expect(await markers()).toEqual(["hui_alert:shopify_overlap:sub_acct"]);
  });

  it("does nothing without a Shopify charge", async () => {
    await stripePlan("acct", "pro");
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");
    expect(update).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("a test charge or a remainder does not end the Stripe plan", async () => {
    await stripePlan("acct", "starter");
    await shopifyPlan("acct", "agency", { test: true });
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");

    await stripePlan("other", "starter");
    await db.insert(shopifyPlanRemainders).values({
      accountId: "other",
      shopDomain: "gone.myshopify.com",
      plan: "agency",
      interval: "month",
      endsAt: new Date("2099-01-01T00:00:00Z"),
    });
    expect(await settleBillingOverlap(db, "other", deps)).toBe("none");
    expect(update).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(await markers()).toEqual([]);
  });

  it.each([
    ["moved above the Shopify plan", { plan: "agency" as const }],
    ["set to end", { cancelAtPeriodEnd: true }],
  ])("a card plan %s while the subscription's lock was awaited is left alone", async (_label, change) => {
    await stripePlan("acct", "pro");
    await shopifyPlan("acct", "pro");
    // The webhook mirrors a change between the first read and the lock on the subscription.
    const racing = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "transaction") return typeof value === "function" ? value.bind(target) : value;
        return (fn: (tx: unknown) => Promise<unknown>) =>
          target.transaction((tx) => {
            let locks = 0;
            return fn(new Proxy(tx, {
              get(t, k) {
                const v = Reflect.get(t, k) as unknown;
                if (k !== "execute") return typeof v === "function" ? v.bind(t) : v;
                return async (q: Parameters<typeof tx.execute>[0]) => {
                  if (++locks === 2) await t.update(subscriptions).set(change).where(eq(subscriptions.id, "sub_acct"));
                  return t.execute(q);
                };
              },
            }));
          });
      },
    });
    expect(await settleBillingOverlap(racing, "acct", deps)).toBe("none");
    expect(update).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(await markers()).toEqual([]);
  });

  it("does nothing without a Stripe subscription", async () => {
    await shopifyPlan("acct", "pro");
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");
    await db.insert(subscriptions).values({ id: "sub_old", accountId: "acct", status: "canceled", plan: "pro", interval: "month" });
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");
    expect(update).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("does not update a subscription that is already ending", async () => {
    await stripePlan("acct", "pro", { cancelAtPeriodEnd: true });
    await stripePlan("other", "pro", { cancelAt: new Date("2099-02-01T00:00:00Z") });
    await shopifyPlan("acct", "agency");
    await shopifyPlan("other", "agency", { shop: "other.myshopify.com" });
    expect(await settleBillingOverlap(db, "acct", deps)).toBe("none");
    expect(await settleBillingOverlap(db, "other", deps)).toBe("none");
    expect(update).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("a Stripe error is not swallowed by the single call and is counted by the sweep", async () => {
    await stripePlan("acct", "pro");
    await shopifyPlan("acct", "pro");
    await stripePlan("other", "agency");
    await shopifyPlan("other", "starter", { shop: "other.myshopify.com" });
    class StripeConnectionError extends Error {
      override name = "StripeConnectionError";
    }
    update.mockRejectedValue(new StripeConnectionError("down"));
    await expect(settleBillingOverlap(db, "acct", deps)).rejects.toThrow("down");
    // The marker claim rolled back with the transaction: the next pass tries again and alerts.
    expect(await markers()).toEqual([]);
    expect((await mirror()).cancelAtPeriodEnd).toBe(false);

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sweepBillingOverlaps(db, deps)).toEqual({ scheduled: 0, kept: 1, failed: 1 });
    expect(log.mock.calls.flat().join(" ")).toContain("StripeConnectionError");
    expect(log.mock.calls.flat().join(" ")).not.toContain("down");
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("the sweep schedules, keeps and skips accounts", async () => {
    await stripePlan("acct", "pro");
    await shopifyPlan("acct", "agency");
    await stripePlan("other", "agency");
    await shopifyPlan("other", "pro", { shop: "other.myshopify.com" });
    await db.insert(user).values({ id: "card-only", name: "C", email: "c@x.com", emailVerified: true });
    await stripePlan("card-only", "pro");
    expect(await sweepBillingOverlaps(db, deps)).toEqual({ scheduled: 1, kept: 1, failed: 0 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("sub_acct", { cancel_at_period_end: true }, IN_LOCK_STRIPE_OPTIONS);
  });

  it("the alert text has no email address and no token", async () => {
    await stripePlan("acct", "pro", { id: "sub_secret123" });
    await shopifyPlan("acct", "agency");
    await stripePlan("other", "agency", { id: "sub_other456" });
    await shopifyPlan("other", "starter", { shop: "other.myshopify.com" });
    await settleBillingOverlap(db, "acct", deps);
    await settleBillingOverlap(db, "other", deps);
    expect(alert).toHaveBeenCalledTimes(2);
    for (const [text] of alert.mock.calls) {
      expect(text).not.toMatch(/@/);
      expect(text).not.toMatch(/sub_|shpat_|myshopify|token/i);
    }
  });
});
