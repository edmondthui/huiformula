import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { changeItems, sites } from "@/lib/db/schema";
import { targetKey, type ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";

async function insertSite(db: Db) {
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: "https://example.com", domain: "example.com" })
    .returning();
  return site;
}

const target: ChangeTarget = { url: "https://example.com/a", objectType: "post", objectId: 12 };

function item(siteId: string, status: "pending" | "rejected") {
  return {
    siteId,
    type: "seo_title" as const,
    target,
    targetKey: targetKey(target),
    proposedValue: "New title",
    reason: "Too long",
    mode: "manual" as const,
    status,
  };
}

describe("queue schema", () => {
  it("rejects two pending items for the same site, target and type", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    await db.insert(changeItems).values(item(site.id, "pending"));
    await expect(db.insert(changeItems).values(item(site.id, "pending"))).rejects.toThrow();
  });

  it("allows a pending and a rejected item with the same key", async () => {
    const db = await createTestDb();
    const site = await insertSite(db);
    await db.insert(changeItems).values(item(site.id, "pending"));
    await db.insert(changeItems).values(item(site.id, "rejected"));
    expect(await db.select().from(changeItems)).toHaveLength(2);
  });
});

describe("targetKey", () => {
  it("appends the image src", () => {
    expect(
      targetKey({ url: "https://x.com/a", objectType: "post", objectId: 12, imageSrc: "/a.jpg" }),
    ).toBe("post:12|img:/a.jpg");
  });
  it("falls back to the url for unmapped targets", () => {
    expect(targetKey({ url: "https://x.com/a", objectType: null, objectId: null })).toBe(
      "url:https://x.com/a",
    );
  });
  it("appends link and section parts", () => {
    expect(
      targetKey({ url: "u", objectType: "page", objectId: 3, linkHref: "/b", sectionHeading: "H" }),
    ).toBe("page:3|link:/b|sec:H");
  });
});
