import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { articleTopics, sites } from "@/lib/db/schema";

let db: Db;
let siteId: string;
let otherSiteId: string;

beforeEach(async () => {
  db = await createTestDb();
  const [a] = await db.insert(sites).values({ accountId: "acct", url: "https://a.example/", domain: "a.example" }).returning();
  const [b] = await db.insert(sites).values({ accountId: "acct", url: "https://b.example/", domain: "b.example" }).returning();
  siteId = a.id;
  otherSiteId = b.id;
});

let n = 0;
function topic(over: Partial<typeof articleTopics.$inferInsert> = {}) {
  n += 1;
  return {
    siteId,
    title: `T${n}`,
    targetQuery: `q${n}`,
    queryKey: `q${n}`,
    intent: "informational" as const,
    source: "ai" as const,
    ...over,
  };
}

describe("article_topics kind columns", () => {
  it("defaults to a new article with no target or supported page", async () => {
    const [t] = await db.insert(articleTopics).values(topic()).returning();
    expect(t.kind).toBe("new");
    expect(t.targetUrl).toBeNull();
    expect(t.supportsUrl).toBeNull();
    expect(t.targetKey).toBeNull();
  });

  it("allows one live improve topic per page", async () => {
    const improve = { kind: "improve" as const, targetKey: "example.com/p" };
    await db.insert(articleTopics).values(topic(improve));
    await expect(db.insert(articleTopics).values(topic(improve))).rejects.toThrow();
    await expect(db.insert(articleTopics).values(topic({ ...improve, status: "accepted" }))).rejects.toThrow();
  });

  it("lets a rejected improve topic, another site or another page through", async () => {
    const improve = { kind: "improve" as const, targetKey: "example.com/p" };
    await db.insert(articleTopics).values(topic({ ...improve, status: "rejected" }));
    await db.insert(articleTopics).values(topic(improve));
    await db.insert(articleTopics).values(topic({ ...improve, siteId: otherSiteId }));
    await db.insert(articleTopics).values(topic({ kind: "improve", targetKey: "example.com/q" }));
  });

  it("does not constrain new topics with a null target key", async () => {
    await db.insert(articleTopics).values(topic());
    await db.insert(articleTopics).values(topic());
  });
});
