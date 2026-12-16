import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, connections, runs, shopifyInstallations, shopifyWebhookEvents, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const SHOP = "hui-dev-test.myshopify.com";

async function insertSite(db: Db, n: number) {
  const [site] = await db.insert(sites).values({ accountId: "acct_1", url: `https://s${n}.example.com`, domain: `s${n}.example.com` }).returning();
  return site;
}

function shopifyConn(siteId: string, status: "active" | "disconnected" = "active") {
  return { siteId, platform: "shopify" as const, status, secretEnc: "", capabilities: [], shopDomain: SHOP };
}

describe("shopify schema", () => {
  it("a second live connection for the same shop is refused", async () => {
    const db = await createTestDb();
    const [a, b] = [await insertSite(db, 1), await insertSite(db, 2)];
    await db.insert(connections).values(shopifyConn(a.id));
    await expect(db.insert(connections).values(shopifyConn(b.id))).rejects.toMatchObject({ cause: { message: expect.stringContaining("connections_shop_uq") } });
  });

  it("a disconnected row does not block a new connection for that shop", async () => {
    const db = await createTestDb();
    const [a, b] = [await insertSite(db, 1), await insertSite(db, 2)];
    await db.insert(connections).values(shopifyConn(a.id, "disconnected"));
    await db.insert(connections).values(shopifyConn(b.id));
    expect(await db.select().from(connections).where(eq(connections.shopDomain, SHOP))).toHaveLength(2);
  });

  it("one installation per shop", async () => {
    const db = await createTestDb();
    const row = { shopDomain: SHOP, appId: "app", status: "active" as const, installedAt: new Date() };
    await db.insert(shopifyInstallations).values(row);
    await expect(db.insert(shopifyInstallations).values(row)).rejects.toMatchObject({ cause: { message: expect.stringContaining("shopify_installations_pkey") } });
    const [got] = await db.select().from(shopifyInstallations);
    expect(got.accessEnc).toBe("");
    expect(got.billingStatus).toBe("none");
  });

  it("stores a 13-digit article id and blog id", async () => {
    const db = await createTestDb();
    const site = await insertSite(db, 1);
    const [run] = await db.insert(runs).values({ siteId: site.id, type: "audit", mode: "free", tokenBudget: 1 }).returning();
    const [topic] = await db
      .insert(articleTopics)
      .values({ siteId: site.id, title: "t", targetQuery: "q", queryKey: "q", intent: "informational", source: "ai", sourceRunId: run.id })
      .returning();
    const [row] = await db
      .insert(articles)
      .values({ siteId: site.id, topicId: topic.id, status: "writing", runId: run.id, wpPostId: 5551234567890, categoryId: 98123456789 })
      .returning();
    expect(row.wpPostId).toBe(5551234567890);
    expect(row.categoryId).toBe(98123456789);
  });

  it("a duplicate webhook id is refused", async () => {
    const db = await createTestDb();
    await db.insert(shopifyWebhookEvents).values({ id: "w-1", topic: "app/uninstalled", shopDomain: SHOP });
    await expect(db.insert(shopifyWebhookEvents).values({ id: "w-1", topic: "app/uninstalled", shopDomain: SHOP })).rejects.toMatchObject({ cause: { message: expect.stringContaining("shopify_webhook_events_pkey") } });
  });

  it("webhook ids are indexed by shop domain (deletion and shop/redact delete by it)", async () => {
    const db = await createTestDb();
    const result = (await db.execute(
      sql`select indexdef from pg_indexes where tablename = 'shopify_webhook_events' and indexname = 'shopify_webhook_events_shop_domain_idx'`,
    )) as unknown as { rows: { indexdef: string }[] };
    expect(result.rows.map((r) => r.indexdef)).toEqual([expect.stringContaining("(shop_domain)")]);
  });
});
