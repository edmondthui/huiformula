import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleTopics, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

async function insertSite(db: Db, domain: string) {
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: `https://${domain}`, domain })
    .returning();
  return site;
}

const topic = (siteId: string) => ({
  siteId,
  title: "Best burr grinders",
  targetQuery: "best burr grinder",
  queryKey: "best burr grinder",
  intent: "commercial" as const,
  source: "ai" as const,
});

describe("article_topics schema", () => {
  it("applies defaults", async () => {
    const db = await createTestDb();
    const site = await insertSite(db, "a.com");
    const [row] = await db.insert(articleTopics).values(topic(site.id)).returning();
    expect(row.status).toBe("suggested");
    expect(row.reason).toBe("");
    expect(row.intentEdited).toBe(false);
    expect(row.decidedAt).toBeNull();
    expect(row.sourceRunId).toBeNull();
  });

  it("rejects the same queryKey twice on one site", async () => {
    const db = await createTestDb();
    const site = await insertSite(db, "a.com");
    await db.insert(articleTopics).values(topic(site.id));
    await expect(db.insert(articleTopics).values(topic(site.id))).rejects.toThrow();
  });

  it("allows the same queryKey on a different site", async () => {
    const db = await createTestDb();
    const a = await insertSite(db, "a.com");
    const b = await insertSite(db, "b.com");
    await db.insert(articleTopics).values(topic(a.id));
    await db.insert(articleTopics).values(topic(b.id));
  });
});
