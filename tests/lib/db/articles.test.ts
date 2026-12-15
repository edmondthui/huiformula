import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, interviewMessages, siteWritingProfiles, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

async function seed(db: Db) {
  const [site] = await db.insert(sites).values({ accountId: "acct_1", url: "https://a.com", domain: "a.com" }).returning();
  const [topic] = await db
    .insert(articleTopics)
    .values({ siteId: site.id, title: "t", targetQuery: "q", queryKey: "q", intent: "informational", source: "ai" })
    .returning();
  return { site, topic };
}

describe("article writer schema", () => {
  it("allows one article per topic", async () => {
    const db = await createTestDb();
    const { site, topic } = await seed(db);
    await db.insert(articles).values({ siteId: site.id, topicId: topic.id, status: "interviewing" });
    await expect(db.insert(articles).values({ siteId: site.id, topicId: topic.id, status: "interviewing" })).rejects.toThrow();
  });

  it("applies article and interview message defaults", async () => {
    const db = await createTestDb();
    const { site, topic } = await seed(db);
    const [a] = await db.insert(articles).values({ siteId: site.id, topicId: topic.id, status: "interviewing" }).returning();
    expect(a.interviewSkipped).toBe(false);
    expect(a.html).toBeNull();
    expect(a.readyToWriteAt).toBeNull();
    const [m] = await db.insert(interviewMessages).values({ articleId: a.id, role: "owner", content: "hi" }).returning();
    expect(m.createdAt).toBeInstanceOf(Date);
  });

  it("defaults a writing profile to empty voice and story", async () => {
    const db = await createTestDb();
    const { site } = await seed(db);
    const [p] = await db.insert(siteWritingProfiles).values({ siteId: site.id }).returning();
    expect(p.voice).toBe("");
    expect(p.story).toBe("");
    expect(p.voiceBuiltAt).toBeNull();
    expect(p.updatedAt).toBeInstanceOf(Date);
  });

  it("defaults the new site columns", async () => {
    const db = await createTestDb();
    const { site } = await seed(db);
    expect(site.interviewsEnabled).toBe(true);
    expect(site.articlePublishStatus).toBe("draft");
    expect(site.articleLanguage).toBeNull();
  });
});
