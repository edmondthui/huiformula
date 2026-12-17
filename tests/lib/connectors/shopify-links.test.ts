import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites } from "@/lib/db/schema";
import { shopifyLinkedSites } from "@/lib/connectors/shopify-links";
import { createTestDb } from "../../helpers/db";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

async function linkedStore(domain: string, shopDomain: string, status: "active" | "error" | "uninstalled", billingStatus: "active" | "none") {
  const [site] = await db.insert(sites).values({ accountId: "acct", url: `https://${domain}/`, domain }).returning();
  await db.insert(shopifyInstallations).values({ shopDomain, appId: "fake", status, installedAt: new Date(), billingStatus, billingPlan: billingStatus === "active" ? "pro" : null });
  await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [] });
}

describe("shopifyLinkedSites", () => {
  it("planActive needs an installed store with an active charge: an uninstalled store's stale status never counts", async () => {
    await linkedStore("a.com", "a.myshopify.com", "active", "active");
    await linkedStore("b.com", "b.myshopify.com", "error", "active");
    await linkedStore("c.com", "c.myshopify.com", "uninstalled", "active");
    await linkedStore("d.com", "d.myshopify.com", "active", "none");
    const rows = await shopifyLinkedSites(db, "acct");
    expect(Object.fromEntries(rows.map((r) => [r.domain, r.planActive]))).toEqual({ "a.com": true, "b.com": true, "c.com": false, "d.com": false });
  });
});
