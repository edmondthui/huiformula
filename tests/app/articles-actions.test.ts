import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
}));
const trigger = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async (k: string) => `key(${k})` },
  tasks: { trigger },
}));

import { acceptTopic, addTopic, changeIntent, changeIntentForm, rejectTopic, restoreTopic, suggestMore } from "@/app/(app)/sites/[siteId]/articles/actions";

let db: Db;
let siteId: string;
let otherSiteId: string;
const topic = async (id: string) => (await db.select().from(articleTopics).where(eq(articleTopics.id, id)))[0];
const articles = (q: string, filters = "") => `REDIRECT:/sites/${siteId}/articles?${filters}q=${q}`;

async function make(over: Partial<typeof articleTopics.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(articleTopics)
    .values({
      siteId,
      title: "How to clean a plush",
      targetQuery: "how to clean a plush",
      queryKey: "how to clean a plush",
      intent: "informational",
      source: "ai",
      ...over,
    })
    .returning({ id: articleTopics.id });
  return row.id;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const topicsRun = (over: Partial<typeof runs.$inferInsert> = {}) =>
  db.insert(runs).values({ siteId, type: "topics", mode: "paid", status: "succeeded", tokenBudget: 1, startedAt: new Date(), ...over });

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  trigger.mockResolvedValue({ id: "run_1" });
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://example.com", domain: "example.com" },
      { accountId: "intruder", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherSiteId = o.id;
  await db.insert(aiCredentials).values({
    accountId: "acct", provider: "anthropic", model: "claude-sonnet-4-5", keyEnc: "enc", keyLast4: "1234", validatedAt: new Date(),
  });
});

describe("owner checks", () => {
  it("404s for a non-owner", async () => {
    const theirs = await make({ siteId: otherSiteId });
    await expect(acceptTopic(otherSiteId, theirs)).rejects.toThrow("NOT_FOUND");
    await expect(suggestMore(otherSiteId)).rejects.toThrow("NOT_FOUND");
    await expect(addTopic(otherSiteId, form({ title: "T", targetQuery: "q", intent: "informational" }))).rejects.toThrow("NOT_FOUND");
    // My site id with their topic, or a malformed id.
    await expect(acceptTopic(siteId, theirs)).rejects.toThrow("NOT_FOUND");
    await expect(rejectTopic(siteId, "not-a-uuid")).rejects.toThrow("NOT_FOUND");
    expect((await topic(theirs)).status).toBe("suggested");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("non-paid owner goes back to the locked tab; signed-out goes to sign-in", async () => {
    const id = await make();
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(acceptTopic(siteId, id)).rejects.toThrow(`REDIRECT:/sites/${siteId}/articles`);
    state.user = null;
    await expect(acceptTopic(siteId, id)).rejects.toThrow("REDIRECT:/sign-in");
    expect((await topic(id)).status).toBe("suggested");
  });
});

describe("decisions", () => {
  it("accept, reject and restore move the topic and keep the filters", async () => {
    const id = await make();
    await expect(acceptTopic(siteId, id, { intent: "informational", status: "suggested" })).rejects.toThrow(
      articles("accepted", "intent=informational&status=suggested&"),
    );
    expect((await topic(id)).status).toBe("accepted");
    await expect(rejectTopic(siteId, id, { intent: "<x>", status: "nope" })).rejects.toThrow(articles("rejected"));
    expect((await topic(id)).status).toBe("rejected");
    await expect(restoreTopic(siteId, id)).rejects.toThrow(articles("restored"));
    expect(await topic(id)).toMatchObject({ status: "suggested", decidedAt: null });
  });

  it("keeps a valid page size across the redirect and drops an invalid one", async () => {
    const id = await make();
    await expect(acceptTopic(siteId, id, { status: "suggested", limit: 300 })).rejects.toThrow(articles("accepted", "status=suggested&limit=300&"));
    await expect(rejectTopic(siteId, id, { limit: 100 })).rejects.toThrow(articles("rejected"));
    for (const limit of [250, 0, 1100, -100, 300.5, "300" as never, NaN])
      await expect(restoreTopic(siteId, id, { limit })).rejects.toThrow(articles("restored"));
  });

  it("addTopic reads filterLimit", async () => {
    await expect(addTopic(siteId, form({ title: "T", targetQuery: "q", intent: "informational", filterLimit: "300" }))).rejects.toThrow(articles("added", "limit=300&"));
    await expect(addTopic(siteId, form({ title: "T2", targetQuery: "q2", intent: "informational", filterLimit: "abc" }))).rejects.toThrow(articles("added"));
  });

  it("changeIntent sets the intent and marks it edited", async () => {
    const id = await make();
    await expect(changeIntent(siteId, id, "commercial")).rejects.toThrow(articles("intent"));
    expect(await topic(id)).toMatchObject({ intent: "commercial", intentEdited: true });
  });

  it("changeIntent rejects an unknown intent", async () => {
    const id = await make();
    await expect(changeIntent(siteId, id, "shopping" as never)).rejects.toThrow("NOT_FOUND");
    await expect(changeIntent(siteId, id, 7 as never)).rejects.toThrow("NOT_FOUND");
    expect(await topic(id)).toMatchObject({ intent: "informational", intentEdited: false });
  });

  it("changeIntentForm reads the intent from form data and keeps the filters, including limit", async () => {
    const id = await make();
    await expect(changeIntentForm(siteId, id, { status: "suggested", limit: 300 }, form({ intent: "transactional" }))).rejects.toThrow(
      articles("intent", "status=suggested&limit=300&"),
    );
    expect(await topic(id)).toMatchObject({ intent: "transactional", intentEdited: true });
  });

  it("changeIntentForm rejects a missing or unknown intent", async () => {
    const id = await make();
    await expect(changeIntentForm(siteId, id, {}, form({ intent: "shopping" }))).rejects.toThrow("NOT_FOUND");
    await expect(changeIntentForm(siteId, id, {}, form({}))).rejects.toThrow("NOT_FOUND");
    expect(await topic(id)).toMatchObject({ intent: "informational", intentEdited: false });
  });

  it("decisions stay open on a paused site", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const id = await make();
    await expect(acceptTopic(siteId, id)).rejects.toThrow(articles("accepted"));
    await expect(rejectTopic(siteId, id)).rejects.toThrow(articles("rejected"));
    await expect(restoreTopic(siteId, id)).rejects.toThrow(articles("restored"));
    await expect(changeIntent(siteId, id, "navigational")).rejects.toThrow(articles("intent"));
    await expect(addTopic(siteId, form({ title: "Plush care", targetQuery: "plush care", intent: "informational" }))).rejects.toThrow(
      articles("added"),
    );
  });
});

describe("restoring an improve topic whose page is taken", () => {
  it("restore and accept go back with page_taken and leave the topic rejected", async () => {
    const a = await make({ kind: "improve", targetUrl: "https://example.com/blog/x", targetKey: "example.com/blog/x", status: "rejected" });
    await make({ kind: "improve", targetUrl: "https://example.com/blog/x", targetKey: "example.com/blog/x", queryKey: "plush wash", targetQuery: "plush wash" });
    await expect(restoreTopic(siteId, a)).rejects.toThrow(articles("page_taken"));
    await expect(acceptTopic(siteId, a)).rejects.toThrow(articles("page_taken"));
    expect(await topic(a)).toMatchObject({ status: "rejected" });
  });
});

describe("addTopic", () => {
  it("adds an accepted manual topic", async () => {
    await expect(addTopic(siteId, form({ title: "Best plush toys", targetQuery: "best plush toys", intent: "commercial" }))).rejects.toThrow(
      articles("added"),
    );
    const [row] = await db.select().from(articleTopics).where(eq(articleTopics.siteId, siteId));
    expect(row).toMatchObject({ source: "manual", status: "accepted", intent: "commercial" });
  });

  it("promotes an existing topic with the same query", async () => {
    const id = await make({ status: "rejected" });
    await expect(addTopic(siteId, form({ title: "Plush cleaning", targetQuery: "How to clean a plush", intent: "informational" }))).rejects.toThrow(
      articles("promoted"),
    );
    expect(await topic(id)).toMatchObject({ status: "accepted", title: "Plush cleaning" });
  });

  it("promoting an improve topic flashes promoted_improve", async () => {
    await make({ kind: "improve", targetUrl: "https://example.com/blog/x", targetKey: "example.com/blog/x" });
    await expect(addTopic(siteId, form({ title: "Plush cleaning", targetQuery: "How to clean a plush", intent: "informational" }))).rejects.toThrow(
      articles("promoted_improve"),
    );
  });

  it("promoting a rejected improve topic whose page is taken flashes page_taken", async () => {
    const id = await make({ kind: "improve", targetUrl: "https://example.com/blog/x", targetKey: "example.com/blog/x", status: "rejected" });
    await make({ kind: "improve", targetUrl: "https://example.com/blog/x", targetKey: "example.com/blog/x", queryKey: "plush wash", targetQuery: "plush wash" });
    await expect(addTopic(siteId, form({ title: "Plush cleaning", targetQuery: "How to clean a plush", intent: "informational" }))).rejects.toThrow(
      articles("page_taken"),
    );
    expect(await topic(id)).toMatchObject({ status: "rejected" });
  });

  it("keeps the filters sent with the form", async () => {
    await expect(
      addTopic(siteId, form({ title: "T", targetQuery: "q", intent: "informational", filterIntent: "commercial", filterStatus: "accepted" })),
    ).rejects.toThrow(articles("added", "intent=commercial&status=accepted&"));
  });

  it("refuses invalid, over-length or missing input", async () => {
    await expect(addTopic(siteId, form({ title: "", targetQuery: "q", intent: "informational" }))).rejects.toThrow(articles("invalid"));
    await expect(addTopic(siteId, form({ title: "T", targetQuery: "q", intent: "shopping" }))).rejects.toThrow(articles("invalid"));
    await expect(addTopic(siteId, form({ title: "T", intent: "informational" }))).rejects.toThrow(articles("invalid"));
    await expect(addTopic(siteId, form({ title: "x".repeat(121), targetQuery: "q", intent: "informational" }))).rejects.toThrow(articles("too_long"));
    expect(await db.select().from(articleTopics)).toHaveLength(0);
  });
});

describe("suggestMore", () => {
  it("suggestMore reserves a queued topics run, hands it off once and redirects q=suggesting", async () => {
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
    expect(trigger).toHaveBeenCalledTimes(1);
    const [row] = await db.select().from(runs).where(eq(runs.type, "topics"));
    expect(row).toMatchObject({ status: "queued", triggerRunId: "run_1", startedAt: null });
    expect(trigger).toHaveBeenCalledWith("suggest-topics", { siteId, reason: "manual", runId: row.id }, { idempotencyKey: `key(topics:run:${row.id})` });
  });

  it("the q=suggesting redirect carries since = the enqueue time in ms, after the filters", async () => {
    const before = Date.now();
    const err = await suggestMore(siteId, { intent: "commercial", status: "bogus" }).catch((e: Error) => e);
    const after = Date.now();
    const m = /^REDIRECT:\/sites\/[^?]+\/articles\?intent=commercial&q=suggesting&since=(\d+)$/.exec((err as Error).message);
    expect(m).not.toBeNull();
    const since = Number(m![1]);
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(after);
  });

  it("a refused or failed hand-off carries no since", async () => {
    trigger.mockRejectedValueOnce(new Error("down"));
    const err = await suggestMore(siteId).catch((e: Error) => e);
    expect((err as Error).message).toBe(articles("not_started"));
  });

  it("a second click while the run waits in the queue is refused (q=running); the trigger is called once", async () => {
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
    await expect(suggestMore(siteId)).rejects.toThrow(articles("running"));
    expect(trigger).toHaveBeenCalledTimes(1);
    // Once it finished, the next click is a new run with its own key.
    await db.update(runs).set({ status: "succeeded", startedAt: new Date() }).where(eq(runs.type, "topics"));
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
    expect(trigger).toHaveBeenCalledTimes(2);
    const keys = trigger.mock.calls.map((c) => (c[2] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("a failed hand-off fails the reserved row so the next click can reserve again", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    trigger.mockRejectedValueOnce(new Error("down"));
    await expect(suggestMore(siteId)).rejects.toThrow(articles("not_started"));
    const [row] = await db.select().from(runs).where(eq(runs.type, "topics"));
    expect(row.status).toBe("failed");
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
    expect(trigger).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("a hand-off that never started does not use up a daily slot", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) {
      trigger.mockRejectedValueOnce(new Error("down"));
      await expect(suggestMore(siteId)).rejects.toThrow(articles("not_started"));
    }
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
    log.mockRestore();
  });

  it("the 24h limit counts a queued run (not started yet)", async () => {
    await topicsRun({ status: "succeeded" });
    await topicsRun({ status: "failed" });
    await topicsRun({ status: "queued", startedAt: null, enqueuedAt: new Date() });
    await expect(suggestMore(siteId)).rejects.toThrow(articles("limit"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("without an AI key redirects q=no_key and enqueues nothing", async () => {
    await db.delete(aiCredentials);
    await expect(suggestMore(siteId, { intent: "commercial" })).rejects.toThrow(articles("no_key", "intent=commercial&"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("refuses while a topics run is in flight", async () => {
    await topicsRun({ status: "running" });
    await expect(suggestMore(siteId)).rejects.toThrow(articles("running"));
    await db.update(runs).set({ status: "queued", startedAt: null, enqueuedAt: new Date() });
    await expect(suggestMore(siteId)).rejects.toThrow(articles("running"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("refuses after 3 topics runs in 24 hours", async () => {
    await topicsRun({ status: "succeeded" });
    await topicsRun({ status: "failed" });
    await topicsRun({ status: "succeeded", startedAt: new Date(Date.now() - 23 * 3600_000) });
    // Older than 24 hours: not counted.
    await topicsRun({ status: "succeeded", startedAt: new Date(Date.now() - 25 * 3600_000) });
    await expect(suggestMore(siteId)).rejects.toThrow(articles("limit"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("two runs in 24 hours still allows one more", async () => {
    await topicsRun();
    await topicsRun();
    await expect(suggestMore(siteId)).rejects.toThrow(articles("suggesting"));
  });

  it("suggestMore on a paused site redirects q=paused", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(suggestMore(siteId)).rejects.toThrow(articles("paused"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("a failed hand-off redirects q=not_started", async () => {
    trigger.mockRejectedValueOnce(new Error("trigger down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(suggestMore(siteId)).rejects.toThrow(articles("not_started"));
    expect(log).toHaveBeenCalledWith(expect.any(String), "Error");
    log.mockRestore();
  });
});
