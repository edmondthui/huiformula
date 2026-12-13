import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { sites, user } from "@/lib/db/schema";
import { isSiteEntitled } from "@/lib/daily/entitlement";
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

async function addSite(accountId: string, dailyEnabled: boolean) {
  const [s] = await db.insert(sites).values({ accountId, url: "https://e.com", domain: "e.com", dailyEnabled }).returning();
  return s.id;
}

describe("isSiteEntitled", () => {
  it("daily enabled + beta owner is entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("beta", true))).toBe(true);
  });
  it("daily enabled + non-beta owner is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("plain", true))).toBe(false);
  });
  it("daily disabled + beta owner is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("beta", false))).toBe(false);
  });
  it("daily enabled + unverified beta email is not entitled", async () => {
    expect(await isSiteEntitled(db, await addSite("unv", true))).toBe(false);
  });
  it("unknown site is not entitled", async () => {
    expect(await isSiteEntitled(db, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });
});
