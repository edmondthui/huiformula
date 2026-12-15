import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  suggest: vi.fn(),
  Abort: class AbortTaskRunError extends Error {},
}));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: h.Abort,
  idempotencyKeys: { create: async (key: string) => `idem:${key}` },
  tasks: { trigger: vi.fn() },
}));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/topics/suggest", () => ({ suggestTopics: h.suggest, TOPICS_TOKEN_BUDGET: 40_000 }));

import { TOPICS_FAILED_COPY } from "@/lib/topics/enqueue";
import { suggestTopicsTask } from "@/trigger/suggest-topics";

type Cfg = {
  id: string;
  machine: string;
  maxDuration: number;
  queue: { name: string; concurrencyLimit: number };
  retry: { maxAttempts: number };
  run: (p: unknown, ctx: { ctx: { run: { id: string }; attempt: { number: number } } }) => Promise<unknown>;
  onFailure: (a: { payload: unknown; ctx: { run: { id: string } } }) => Promise<void>;
};
const cfg = suggestTopicsTask as unknown as Cfg;
const ctx = (id: string, attempt = 1) => ({ ctx: { run: { id }, attempt: { number: attempt } } });
let siteId: string;

beforeEach(async () => {
  h.db = await createTestDb();
  h.suggest.mockReset();
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

const reserve = async () => {
  const [r] = await h.db.insert(runs).values({ siteId, type: "topics", mode: "paid", status: "queued", tokenBudget: 40_000, enqueuedAt: new Date() }).returning({ id: runs.id });
  return r.id;
};
const topicsRuns = () => h.db.select().from(runs).where(eq(runs.type, "topics"));

describe("suggest-topics task", () => {
  it("has the configured id, machine, duration, queue and retry", () => {
    expect(cfg).toMatchObject({ id: "suggest-topics", machine: "small-1x", maxDuration: 300, queue: { name: "suggest-topics", concurrencyLimit: 5 } });
    expect(cfg.retry.maxAttempts).toBe(2);
  });

  it("claims the reserved row (running, startedAt set), marks it succeeded on ran", async () => {
    const runId = await reserve();
    h.suggest.mockImplementationOnce(async () => {
      const [mid] = await topicsRuns();
      expect(mid).toMatchObject({ id: runId, status: "running", triggerRunId: "run_1", claimedBy: "run_1" });
      expect(mid.startedAt).toBeInstanceOf(Date);
      return { outcome: "ran", inserted: 3 };
    });
    const out = await cfg.run({ siteId, reason: "auto", runId }, ctx("run_1"));
    expect(out).toMatchObject({ outcome: "ran", inserted: 3 });
    const rows = await topicsRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: runId, siteId, mode: "paid", tokenBudget: 40_000, status: "succeeded", triggerRunId: "run_1", claimedBy: "run_1" });
    expect(rows[0].finishedAt).toBeInstanceOf(Date);
    const opts = h.suggest.mock.calls[0][1];
    expect(opts).toMatchObject({ siteId, accountId: "acct", runId, model: null });
    expect(opts.budget.remaining).toBe(40_000);
  });

  it("marks the run failed with the fixed copy on no_key / over_cap", async () => {
    for (const outcome of ["no_key", "over_cap"] as const) {
      const runId = await reserve();
      h.suggest.mockResolvedValueOnce({ outcome, inserted: 0 });
      await cfg.run({ siteId, reason: "manual", runId }, ctx(`run_${outcome}`));
      const [row] = await h.db.select().from(runs).where(eq(runs.id, runId));
      expect(row).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY[outcome], internalError: `topics: ${outcome}`, triggerRunId: `run_${outcome}` });
      expect(row.finishedAt).toBeInstanceOf(Date);
    }
  });

  it("a row already finished (failed or succeeded) or missing is not claimed: no AI call", async () => {
    for (const status of ["failed", "succeeded"] as const) {
      const runId = await reserve();
      await h.db.update(runs).set({ status }).where(eq(runs.id, runId));
      expect(await cfg.run({ siteId, reason: "manual", runId }, ctx(`run_${status}`))).toEqual({ skipped: "not_claimed" });
      const [row] = await h.db.select().from(runs).where(eq(runs.id, runId));
      expect(row.status).toBe(status);
    }
    expect(await cfg.run({ siteId, reason: "manual", runId: "00000000-0000-4000-8000-000000000000" }, ctx("run_x"))).toEqual({ skipped: "not_claimed" });
    expect(h.suggest).not.toHaveBeenCalled();
  });

  it("does not claim another site's row", async () => {
    const runId = await reserve();
    const [other] = await h.db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    expect(await cfg.run({ siteId: other.id, reason: "manual", runId }, ctx("run_o"))).toEqual({ skipped: "not_claimed" });
    expect(h.suggest).not.toHaveBeenCalled();
    const [row] = await h.db.select().from(runs).where(eq(runs.id, runId));
    expect(row.status).toBe("queued");
  });

  it("a retry reuses the run row (budget from tokensUsed); onFailure marks it failed with the fixed copy", async () => {
    const runId = await reserve();
    h.suggest.mockImplementationOnce(async () => {
      await h.db.update(runs).set({ tokensUsed: 1_000 }).where(eq(runs.id, runId));
      throw Object.assign(new Error("db blip"), { code: "ECONNRESET" });
    });
    await expect(cfg.run({ siteId, reason: "auto", runId }, ctx("run_r"))).rejects.toThrow();
    h.suggest.mockRejectedValueOnce(new Error("secret detail"));
    await expect(cfg.run({ siteId, reason: "auto", runId }, ctx("run_r", 2))).rejects.toBeInstanceOf(h.Abort);
    expect(h.suggest.mock.calls[1][1].budget.remaining).toBe(39_000);
    await cfg.onFailure({ payload: { siteId, reason: "auto", runId }, ctx: { run: { id: "run_r" } } });
    const rows = await topicsRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: runId, status: "failed", error: TOPICS_FAILED_COPY.failed });
    expect(rows[0].internalError).not.toContain("secret detail");
  });

  it("onFailure fails the reserved row by id even before the task claimed it", async () => {
    const runId = await reserve();
    await cfg.onFailure({ payload: { siteId, reason: "auto", runId }, ctx: { run: { id: "run_never" } } });
    const [row] = await h.db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });
  });

  it("onFailure without a usable payload falls back to the Trigger run id", async () => {
    const runId = await reserve();
    await h.db.update(runs).set({ status: "running", triggerRunId: "run_f" }).where(eq(runs.id, runId));
    await cfg.onFailure({ payload: null, ctx: { run: { id: "run_f" } } });
    const [row] = await h.db.select().from(runs).where(eq(runs.id, runId));
    expect(row.status).toBe("failed");
  });

  it("onFailure leaves a finished topics run alone", async () => {
    const runId = await reserve();
    h.suggest.mockResolvedValue({ outcome: "ran", inserted: 0 });
    await cfg.run({ siteId, reason: "auto", runId }, ctx("run_ok"));
    await cfg.onFailure({ payload: { siteId, reason: "auto", runId }, ctx: { run: { id: "run_ok" } } });
    const [row] = await topicsRuns();
    expect(row.status).toBe("succeeded");
  });

  it("a stored key that can't be decrypted logs its error name only and passes no model", async () => {
    await h.db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "not-a-real-ciphertext-sk-secret", keyLast4: "cret", validatedAt: new Date() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.suggest.mockResolvedValue({ outcome: "no_key", inserted: 0 });
    await cfg.run({ siteId, reason: "auto", runId: await reserve() }, ctx("run_k"));
    expect(h.suggest.mock.calls[0][1].model).toBeNull();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret");
    warn.mockRestore();
  });

  it("a paused site fails the reserved row (fixed copy) and skips", async () => {
    const runId = await reserve();
    await h.db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const out = await cfg.run({ siteId, reason: "auto", runId }, ctx("run_p"));
    expect(out).toEqual({ skipped: "paused" });
    expect(h.suggest).not.toHaveBeenCalled();
    const [row] = await topicsRuns();
    expect(row).toMatchObject({ id: runId, status: "failed", error: TOPICS_FAILED_COPY.failed });
    expect(row.finishedAt).toBeInstanceOf(Date);
  });

  it("aborts on an invalid payload", async () => {
    const runId = await reserve();
    for (const p of [{ siteId: "x", reason: "auto", runId }, { siteId, reason: "bogus", runId }, { siteId, reason: "auto" }, { siteId, reason: "auto", runId: "nope" }, null]) {
      await expect(cfg.run(p, ctx("r"))).rejects.toBeInstanceOf(h.Abort);
    }
    const [row] = await topicsRuns();
    expect(row.status).toBe("queued");
  });
});
