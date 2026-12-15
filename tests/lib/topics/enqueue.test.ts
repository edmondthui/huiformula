import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({ trigger: vi.fn(), create: vi.fn(async (key: string) => `idem:${key}`) }));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: class AbortTaskRunError extends Error {},
  idempotencyKeys: { create: h.create },
  tasks: { trigger: h.trigger },
}));

import { enqueueTopics, topicsAfterRun, TOPICS_AUTO_MAX_SPENT_FAILURES } from "@/lib/topics/enqueue";

let db: Db;
let siteId: string;
let runId: string;

async function addRun(type: "audit" | "daily" | "topics", mode: "free" | "beta" | "paid", status: "succeeded" | "failed" | "queued" | "running", tokensUsed = 0) {
  const [r] = await db.insert(runs).values({ siteId, type, mode, status, tokenBudget: 1, tokensUsed }).returning();
  return r.id;
}

beforeEach(async () => {
  db = await createTestDb();
  h.trigger.mockReset();
  h.create.mockClear();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
  runId = await addRun("audit", "paid", "succeeded");
  vi.stubEnv("HUI_BETA_EMAILS", "owner@shop.example");
});

describe("enqueueTopics", () => {
  it("uses a global idempotency key with a one-hour TTL", async () => {
    await enqueueTopics(siteId, "auto", `topics:auto:${siteId}`);
    expect(h.create).toHaveBeenCalledWith(`topics:auto:${siteId}`, { scope: "global" });
    expect(h.trigger).toHaveBeenCalledWith("suggest-topics", { siteId, reason: "auto" }, { idempotencyKey: `idem:topics:auto:${siteId}`, idempotencyKeyTTL: "1h" });
  });
});

describe("topicsAfterRun", () => {
  it("enqueues after a succeeded paid audit when no topics run has succeeded", async () => {
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
    expect(trigger).toHaveBeenCalledWith(siteId);
  });

  it("enqueues after a succeeded daily run", async () => {
    const trigger = vi.fn(async () => {});
    const daily = await addRun("daily", "beta", "succeeded");
    expect(await topicsAfterRun(db, daily, trigger)).toBe(true);
  });

  it("does not enqueue after a free audit", async () => {
    const trigger = vi.fn(async () => {});
    const free = await addRun("audit", "free", "succeeded");
    expect(await topicsAfterRun(db, free, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("does not enqueue after a failed run or for an owner without paid access", async () => {
    const trigger = vi.fn(async () => {});
    const failed = await addRun("audit", "paid", "failed");
    expect(await topicsAfterRun(db, failed, trigger)).toBe(false);
    vi.stubEnv("HUI_BETA_EMAILS", "someone@else.example");
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("does not enqueue when a topics run already succeeded", async () => {
    await addRun("topics", "paid", "succeeded");
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("does not enqueue when a topics run is queued or running", async () => {
    const trigger = vi.fn(async () => {});
    const queued = await addRun("topics", "paid", "queued");
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, queued));
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("does not enqueue without an AI key or for a paused site", async () => {
    const trigger = vi.fn(async () => {});
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    await db.update(sites).set({ pausedAt: null }).where(eq(sites.id, siteId));
    await db.delete(aiCredentials).where(eq(aiCredentials.accountId, "acct"));
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("no_key run does not block the next automatic run", async () => {
    await addRun("topics", "paid", "failed");
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
  });

  it("stops after 3 failed topics runs that spent tokens (the owner's model keeps failing)", async () => {
    expect(TOPICS_AUTO_MAX_SPENT_FAILURES).toBe(3);
    for (let i = 0; i < 3; i++) await addRun("topics", "paid", "failed", 900);
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("zero-token failures (no_key, over_cap) never count toward the stop", async () => {
    for (let i = 0; i < 3; i++) await addRun("topics", "paid", "failed", 0);
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
  });

  it("2 spent failures still retry automatically", async () => {
    for (let i = 0; i < 2; i++) await addRun("topics", "paid", "failed", 900);
    await addRun("topics", "paid", "failed", 0);
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
  });

  it("spent failures on another site do not count", async () => {
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    for (let i = 0; i < 3; i++) await db.insert(runs).values({ siteId: other.id, type: "topics", mode: "paid", status: "failed", tokenBudget: 1, tokensUsed: 900 });
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
  });

  it("only counts topics runs of this site", async () => {
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    await db.insert(runs).values({ siteId: other.id, type: "topics", mode: "paid", status: "succeeded", tokenBudget: 1 });
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
  });

  it("never throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const trigger = vi.fn(async () => {
      throw new Error("token tr_secret");
    });
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("tr_secret");
    warn.mockRestore();
  });
});
