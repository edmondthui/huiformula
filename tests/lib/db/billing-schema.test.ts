import { describe, expect, it } from "vitest";
import { billingCustomers, sites, stripeEvents, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

describe("billing schema", () => {
  it("rejects a second billing customer with the same stripe customer id", async () => {
    const db = await createTestDb();
    await db.insert(billingCustomers).values({ accountId: "acct_1", stripeCustomerId: "cus_1" });
    await expect(
      db.insert(billingCustomers).values({ accountId: "acct_2", stripeCustomerId: "cus_1" }),
    ).rejects.toThrow();
  });

  it("rejects the same stripe event id twice", async () => {
    const db = await createTestDb();
    await db.insert(stripeEvents).values({ id: "evt_1", type: "customer.subscription.updated" });
    await expect(
      db.insert(stripeEvents).values({ id: "evt_1", type: "customer.subscription.updated" }),
    ).rejects.toThrow();
  });

  it("applies subscription defaults", async () => {
    const db = await createTestDb();
    const [row] = await db
      .insert(subscriptions)
      .values({ id: "sub_1", accountId: "acct_1", status: "active", plan: "pro", interval: "month" })
      .returning();
    expect(row.extraSites).toBe(0);
    expect(row.cancelAtPeriodEnd).toBe(false);
    expect(row.currentPeriodEnd).toBeNull();
    expect(row.paymentFailedNotifiedAt).toBeNull();
  });

  it("creates sites with pausedAt null", async () => {
    const db = await createTestDb();
    const [site] = await db
      .insert(sites)
      .values({ accountId: "acct_1", url: "https://example.com", domain: "example.com" })
      .returning();
    expect(site.pausedAt).toBeNull();
  });
});
