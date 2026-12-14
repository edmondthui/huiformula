import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
beforeEach(async () => {
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com", timezone: "Asia/Hong_Kong", dailyHour: 7, dailyEnabled: true }).returning();
  siteId = s.id;
});

describe("getOwnedSite", () => {
  it("returns the site fields for the owner", async () => {
    expect(await getOwnedSite(db, siteId, "acct")).toEqual({ id: siteId, domain: "example.com", url: "https://example.com", timezone: "Asia/Hong_Kong", dailyHour: 7, dailyEnabled: true, pausedAt: null });
  });
  it("returns null for another account", async () => {
    expect(await getOwnedSite(db, siteId, "other")).toBeNull();
  });
  it("returns null for a malformed id without querying", async () => {
    expect(await getOwnedSite(db, "not-a-uuid", "acct")).toBeNull();
    expect(await getOwnedSite(db, "' OR 1=1 --", "acct")).toBeNull();
  });
  it("returns null for an unknown uuid", async () => {
    expect(await getOwnedSite(db, "00000000-0000-4000-8000-000000000000", "acct")).toBeNull();
  });
});
