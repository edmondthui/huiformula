import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { shopifyPlanRemainders } from "@/lib/db/schema";
import { clearRemaindersForAccount, grantRemainder, REMAINDER_MAX_MS, remainderFromStored } from "@/lib/billing/shopify-remainder";
import { createTestDb } from "../../helpers/db";

const SHOP = "hui-dev-test.myshopify.com";
const NOW = new Date("2026-12-16T12:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

describe("remainderFromStored", () => {
  const row = { billingStatus: "active", billingPlan: "pro", billingInterval: "month" as const, billingPeriodEnd: at(20) };

  it("an active known tier with an end ahead leaves that tier to that end", () => {
    expect(remainderFromStored(row, NOW)).toEqual({ plan: "pro", interval: "month", endsAt: at(20) });
    expect(remainderFromStored({ ...row, billingInterval: null }, NOW)).toEqual({ plan: "pro", interval: null, endsAt: at(20) });
  });

  it("guards the status", () => {
    expect(remainderFromStored({ ...row, billingStatus: "none" }, NOW)).toBeNull();
  });

  it("guards the tier", () => {
    expect(remainderFromStored({ ...row, billingPlan: null }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPlan: "growth" }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPlan: "__proto__" }, NOW)).toBeNull();
  });

  it("guards the end: none, now or past, or more than 366 days ahead", () => {
    expect(remainderFromStored({ ...row, billingPeriodEnd: null }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: NOW }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: at(-1) }, NOW)).toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: new Date(NOW.getTime() + REMAINDER_MAX_MS) }, NOW)).not.toBeNull();
    expect(remainderFromStored({ ...row, billingPeriodEnd: new Date(NOW.getTime() + REMAINDER_MAX_MS + 1) }, NOW)).toBeNull();
    expect(REMAINDER_MAX_MS).toBe(366 * DAY);
  });
});

describe("grantRemainder", () => {
  const grant = (plan: "starter" | "pro" | "agency", endsAt: Date, now = NOW, shopDomain = SHOP) =>
    grantRemainder(db, { accountId: "acct", shopDomain, shopName: "Dev Test", plan, interval: "month", endsAt }, now);
  const rows = () => db.select().from(shopifyPlanRemainders);

  it("grantRemainder keeps a better unexpired row and replaces a worse or ended one", async () => {
    await grant("pro", at(20));
    expect(await rows()).toMatchObject([{ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: at(20) }]);

    // A worse one leaves the better unexpired row as it is.
    await grant("starter", at(30));
    expect(await rows()).toMatchObject([{ plan: "pro", endsAt: at(20) }]);

    // A better (or equal) one replaces it.
    await grant("agency", at(25));
    expect(await rows()).toMatchObject([{ plan: "agency", endsAt: at(25) }]);
    await grant("agency", at(40));
    expect(await rows()).toMatchObject([{ plan: "agency", endsAt: at(40) }]);

    // Once the better row has ended, a worse one replaces it.
    await grant("starter", at(60), at(41));
    expect(await rows()).toMatchObject([{ plan: "starter", endsAt: at(60) }]);

    // Another store of the account is its own row.
    await grant("pro", at(10), NOW, "hui-dev-test-b.myshopify.com");
    expect(await rows()).toHaveLength(2);
  });

  it("clearRemaindersForAccount deletes only that account's rows", async () => {
    await grant("pro", at(20));
    await db.insert(shopifyPlanRemainders).values({ accountId: "other", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: at(20) });
    await clearRemaindersForAccount(db, "acct");
    expect(await rows()).toMatchObject([{ accountId: "other" }]);
  });
});
