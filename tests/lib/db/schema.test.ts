import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

async function insertSite(db: Db) {
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: "https://example.com", domain: "example.com" })
    .returning();
  return site;
}

describe("schema", () => {
  it("inserts a site and an audit run", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    const [run] = await db
      .insert(runs)
      .values({ siteId: site.id, type: "audit", mode: "free", tokenBudget: 1000 })
      .returning();
    const [read] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(read.status).toBe("queued");
    expect(read.tokensUsed).toBe(0);
    expect(read.error).toBeNull();
  });
});
