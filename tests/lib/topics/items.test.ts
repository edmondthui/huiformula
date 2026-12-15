import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { articleTopics, runs, sites } from "@/lib/db/schema";
import { addManualTopic, setTopicIntent, setTopicStatus, topicsRunsSince, latestTopicsRunId } from "@/lib/topics/items";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherSiteId: string;

const topic = async (id: string) => (await db.select().from(articleTopics).where(eq(articleTopics.id, id)))[0];

async function make(over: Partial<typeof articleTopics.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(articleTopics)
    .values({
      siteId,
      title: "How to clean a plush",
      targetQuery: "how to clean a plush",
      queryKey: "how to clean a plush",
      intent: "informational",
      reason: "Under-ranking query.",
      source: "ai",
      ...over,
    })
    .returning({ id: articleTopics.id });
  return row.id;
}

beforeEach(async () => {
  db = await createTestDb();
  const [a, b] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://shop.example/", domain: "shop.example" },
      { accountId: "acct", url: "https://other.example/", domain: "other.example" },
    ])
    .returning();
  siteId = a.id;
  otherSiteId = b.id;
});

describe("setTopicStatus", () => {
  it("accept/reject/restore set status and decidedAt", async () => {
    const id = await make();
    const t1 = new Date("2026-12-14T10:00:00Z");
    expect(await setTopicStatus(db, siteId, id, "accepted", t1)).toBe(true);
    expect(await topic(id)).toMatchObject({ status: "accepted", decidedAt: t1, updatedAt: t1 });

    const t2 = new Date("2026-12-14T11:00:00Z");
    expect(await setTopicStatus(db, siteId, id, "rejected", t2)).toBe(true);
    expect(await topic(id)).toMatchObject({ status: "rejected", decidedAt: t2, updatedAt: t2 });

    const t3 = new Date("2026-12-14T12:00:00Z");
    expect(await setTopicStatus(db, siteId, id, "suggested", t3)).toBe(true);
    expect(await topic(id)).toMatchObject({ status: "suggested", decidedAt: null, updatedAt: t3 });
  });

  it("ignores a topic of another site", async () => {
    const theirs = await make({ siteId: otherSiteId });
    expect(await setTopicStatus(db, siteId, theirs, "accepted")).toBe(false);
    expect(await setTopicIntent(db, siteId, theirs, "commercial")).toBe(false);
    expect(await topic(theirs)).toMatchObject({ status: "suggested", intent: "informational", intentEdited: false, decidedAt: null });
  });
});

describe("setTopicIntent", () => {
  it("setTopicIntent marks intentEdited", async () => {
    const id = await make();
    const before = (await topic(id)).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    expect(await setTopicIntent(db, siteId, id, "commercial")).toBe(true);
    const row = await topic(id);
    expect(row).toMatchObject({ intent: "commercial", intentEdited: true, status: "suggested" });
    expect(row.updatedAt.getTime()).toBeGreaterThan(before.getTime());
  });
});

describe("addManualTopic", () => {
  it("addManualTopic inserts accepted/manual", async () => {
    const res = await addManualTopic(db, siteId, { title: "  Best  plush toys  ", targetQuery: "Best Plush Toys", intent: "commercial" });
    expect(res).toMatchObject({ ok: true, promoted: false });
    if (!res.ok) throw new Error("expected ok");
    const row = await topic(res.id);
    expect(row).toMatchObject({
      siteId,
      title: "Best plush toys",
      targetQuery: "best plush toys",
      queryKey: "best plush toys",
      intent: "commercial",
      reason: "",
      source: "manual",
      status: "accepted",
      intentEdited: false,
      sourceRunId: null,
    });
    expect(row.decidedAt).toBeInstanceOf(Date);
  });

  it("addManualTopic promotes an existing rejected topic with the owner's title and intent", async () => {
    const id = await make({ status: "rejected", decidedAt: new Date("2026-01-01T00:00:00Z") });
    const res = await addManualTopic(db, siteId, { title: "Cleaning plushies, step by step", targetQuery: "How to clean a plush!", intent: "transactional" });
    expect(res).toEqual({ ok: true, id, promoted: true });
    const rows = await db.select().from(articleTopics).where(eq(articleTopics.siteId, siteId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      title: "Cleaning plushies, step by step",
      targetQuery: "how to clean a plush!",
      queryKey: "how to clean a plush",
      intent: "transactional",
      intentEdited: true,
      status: "accepted",
      source: "ai",
    });
    expect(rows[0].decidedAt!.getTime()).toBeGreaterThan(new Date("2026-01-01T00:00:00Z").getTime());
  });

  it("the same query on another site is a separate topic", async () => {
    await make({ siteId: otherSiteId });
    const res = await addManualTopic(db, siteId, { title: "Clean a plush", targetQuery: "how to clean a plush", intent: "informational" });
    expect(res).toMatchObject({ ok: true, promoted: false });
    expect(await db.select().from(articleTopics)).toHaveLength(2);
  });

  it("addManualTopic rejects empty or over-length input", async () => {
    const ok = { title: "Title", targetQuery: "query", intent: "informational" as const };
    expect(await addManualTopic(db, siteId, { ...ok, title: "   " })).toEqual({ ok: false, reason: "invalid" });
    expect(await addManualTopic(db, siteId, { ...ok, targetQuery: "" })).toEqual({ ok: false, reason: "invalid" });
    expect(await addManualTopic(db, siteId, { ...ok, targetQuery: "?!" })).toEqual({ ok: false, reason: "invalid" });
    expect(await addManualTopic(db, siteId, { ...ok, title: "<b>Bold</b>" })).toEqual({ ok: false, reason: "invalid" });
    expect(await addManualTopic(db, siteId, { ...ok, title: "x".repeat(121) })).toEqual({ ok: false, reason: "too_long" });
    expect(await addManualTopic(db, siteId, { ...ok, targetQuery: "q".repeat(101) })).toEqual({ ok: false, reason: "too_long" });
    expect(await db.select().from(articleTopics)).toHaveLength(0);
  });
});

describe("topicsRunsSince", () => {
  const since = new Date("2026-12-13T12:00:00Z");
  const at = (iso: string) => new Date(iso);
  const run = (over: Partial<typeof runs.$inferInsert>) =>
    db.insert(runs).values({ siteId, type: "topics", mode: "paid", status: "succeeded", tokenBudget: 1, ...over });

  it("counts topics runs started in the window, of any status, and reports one in flight", async () => {
    expect(await topicsRunsSince(db, siteId, since)).toEqual({ inFlight: false, count: 0 });
    await run({ status: "succeeded", startedAt: at("2026-12-13T13:00:00Z") });
    await run({ status: "failed", startedAt: at("2026-12-14T09:00:00Z") });
    // Outside the window, another type, another site: not counted.
    await run({ status: "succeeded", startedAt: at("2026-12-13T11:00:00Z") });
    await run({ type: "daily", startedAt: at("2026-12-14T09:00:00Z") });
    await run({ siteId: otherSiteId, startedAt: at("2026-12-14T09:00:00Z") });
    expect(await topicsRunsSince(db, siteId, since)).toEqual({ inFlight: false, count: 2 });
    await run({ status: "running", startedAt: at("2026-12-14T10:00:00Z") });
    expect(await topicsRunsSince(db, siteId, since)).toEqual({ inFlight: true, count: 3 });
  });

  it("a queued run counts as in flight", async () => {
    await run({ status: "queued" });
    expect((await topicsRunsSince(db, siteId, since)).inFlight).toBe(true);
  });
});

describe("latestTopicsRunId", () => {
  const run = (over: Partial<typeof runs.$inferInsert>) =>
    db.insert(runs).values({ siteId, type: "topics", mode: "paid", status: "succeeded", tokenBudget: 1, ...over }).returning({ id: runs.id });

  it("is null without topics runs, else the newest by started_at (nulls last), ignoring other types", async () => {
    expect(await latestTopicsRunId(db, siteId)).toBeNull();
    const [older] = await run({ startedAt: new Date("2026-12-10T00:00:00Z") });
    const [newer] = await run({ startedAt: new Date("2026-12-12T00:00:00Z") });
    await run({ type: "audit", startedAt: new Date("2026-12-14T00:00:00Z") });
    await run({ startedAt: null, status: "queued" });
    expect(older.id).not.toBe(newer.id);
    expect(await latestTopicsRunId(db, siteId)).toBe(newer.id);
  });

  it("breaks a started_at tie by id, descending", async () => {
    const at = new Date("2026-12-12T00:00:00Z");
    const ids = [(await run({ startedAt: at }))[0].id, (await run({ startedAt: at }))[0].id].sort();
    expect(await latestTopicsRunId(db, siteId)).toBe(ids[1]);
  });
});
