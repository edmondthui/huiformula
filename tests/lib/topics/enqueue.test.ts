import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, runs, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({ trigger: vi.fn(), create: vi.fn(async (key: string) => `idem:${key}`) }));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: class AbortTaskRunError extends Error {},
  idempotencyKeys: { create: h.create },
  tasks: { trigger: h.trigger },
}));

import { enqueueTopics, reserveTopicsRun, topicsAfterRun, TOPICS_AUTO_MAX_SPENT_FAILURES, TOPICS_FAILED_COPY } from "@/lib/topics/enqueue";

let db: Db;
let siteId: string;
let runId: string;

async function addRun(type: "audit" | "daily" | "topics", mode: "free" | "beta" | "paid", status: "succeeded" | "failed" | "queued" | "running", tokensUsed = 0) {
  const [r] = await db.insert(runs).values({ siteId, type, mode, status, tokenBudget: 1, tokensUsed }).returning();
  return r.id;
}

beforeEach(async () => {
  vi.unstubAllEnvs();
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

describe("reserveTopicsRun", () => {
  it("reserves a queued paid topics row with the topics budget", async () => {
    const id = await reserveTopicsRun(db, siteId);
    expect(id).toEqual(expect.any(String));
    const [row] = await db.select().from(runs).where(eq(runs.id, id!));
    expect(row).toMatchObject({ siteId, type: "topics", mode: "paid", status: "queued", tokenBudget: 60_000, startedAt: null, triggerRunId: null });
    expect(row.enqueuedAt).toBeInstanceOf(Date);
  });

  it("two concurrent reservations for one site: exactly one id, one null", async () => {
    const got = await Promise.all([reserveTopicsRun(db, siteId), reserveTopicsRun(db, siteId)]);
    expect(got.filter((x) => x !== null)).toHaveLength(1);
    expect(got.filter((x) => x === null)).toHaveLength(1);
  });

  it("null while a topics run is running; free again once it finished", async () => {
    const running = await addRun("topics", "paid", "running");
    expect(await reserveTopicsRun(db, siteId)).toBeNull();
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, running));
    expect(await reserveTopicsRun(db, siteId)).not.toBeNull();
  });

  it("the database refuses a second active topics row for a site", async () => {
    await addRun("topics", "paid", "queued");
    await expect(addRun("topics", "paid", "running")).rejects.toThrow();
    // Other sites and finished rows are unaffected.
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    await db.insert(runs).values({ siteId: other.id, type: "topics", mode: "paid", status: "queued", tokenBudget: 1 });
    await addRun("topics", "paid", "succeeded");
    await addRun("topics", "paid", "failed");
  });
});

describe("enqueueTopics", () => {
  it("reserves, hands off keyed on the run id and records the Trigger run id", async () => {
    h.trigger.mockResolvedValue({ id: "run_t" });
    const id = await enqueueTopics(db, siteId, "manual");
    expect(id).toEqual(expect.any(String));
    expect(h.create).toHaveBeenCalledWith(`topics:run:${id}`, { scope: "global" });
    expect(h.trigger).toHaveBeenCalledWith("suggest-topics", { siteId, reason: "manual", runId: id }, { idempotencyKey: `idem:topics:run:${id}` });
    const [row] = await db.select().from(runs).where(eq(runs.id, id as string));
    expect(row).toMatchObject({ status: "queued", triggerRunId: "run_t" });
  });

  it("returns null without a hand-off while a topics run is queued", async () => {
    await addRun("topics", "paid", "queued");
    expect(await enqueueTopics(db, siteId, "manual")).toBeNull();
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it("a failed hand-off fails the reserved row (fixed copy) and rethrows; the next try reserves again", async () => {
    h.trigger.mockRejectedValueOnce(new Error("down"));
    await expect(enqueueTopics(db, siteId, "manual")).rejects.toThrow("down");
    const [row] = await db.select().from(runs).where(eq(runs.type, "topics"));
    expect(row).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed, internalError: "topics: hand-off failed" });
    expect(row.finishedAt).toBeInstanceOf(Date);
    h.trigger.mockResolvedValueOnce({ id: "run_2" });
    expect(await enqueueTopics(db, siteId, "manual")).toEqual(expect.any(String));
  });
});

describe("topicsAfterRun", () => {
  it("enqueues after a succeeded paid audit when no topics run has succeeded", async () => {
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
    expect(trigger).toHaveBeenCalledWith(siteId);
  });

  it("by default reserves a topics row and hands it off with its run id", async () => {
    h.trigger.mockResolvedValue({ id: "run_auto" });
    expect(await topicsAfterRun(db, runId)).toBe(true);
    const [row] = await db.select().from(runs).where(eq(runs.type, "topics"));
    expect(row).toMatchObject({ status: "queued", triggerRunId: "run_auto" });
    expect(h.trigger).toHaveBeenCalledWith("suggest-topics", { siteId, reason: "auto", runId: row.id }, { idempotencyKey: `idem:topics:run:${row.id}` });
    // A second finished run while that one waits in the queue hands off nothing.
    expect(await topicsAfterRun(db, runId)).toBe(false);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it("a failed default hand-off returns false and leaves no active row", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.trigger.mockRejectedValueOnce(new Error("down"));
    expect(await topicsAfterRun(db, runId)).toBe(false);
    const [row] = await db.select().from(runs).where(eq(runs.type, "topics"));
    expect(row.status).toBe("failed");
    warn.mockRestore();
  });

  it("a Shopify-paid site of an account with no Stripe plan gets topics", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(false);
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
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
    const trigger = vi.fn(async () => "id");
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

  it("a paying owner with no key of their own: enqueues on HUI's free key when it is configured", async () => {
    await db.delete(aiCredentials).where(eq(aiCredentials.accountId, "acct"));
    vi.stubEnv("HUI_FREE_PROVIDER", "google");
    vi.stubEnv("HUI_FREE_MODEL", "gemini-free");
    vi.stubEnv("HUI_FREE_API_KEY", "AIza-house-key");
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
    expect(trigger).toHaveBeenCalledWith(siteId);
  });

  it("a Shopify-paid site of an account with no Stripe plan and no key of its own: enqueues on HUI's free key", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    await db.delete(aiCredentials).where(eq(aiCredentials.accountId, "acct"));
    vi.stubEnv("HUI_FREE_PROVIDER", "google");
    vi.stubEnv("HUI_FREE_MODEL", "gemini-free");
    vi.stubEnv("HUI_FREE_API_KEY", "AIza-house-key");
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const trigger = vi.fn(async () => {});
    expect(await topicsAfterRun(db, runId, trigger)).toBe(true);
    expect(trigger).toHaveBeenCalledWith(siteId);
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
