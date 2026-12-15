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

const topicsRuns = () => h.db.select().from(runs).where(eq(runs.type, "topics"));

describe("suggest-topics task", () => {
  it("has the configured id, machine, duration, queue and retry", () => {
    expect(cfg).toMatchObject({ id: "suggest-topics", machine: "small-1x", maxDuration: 300, queue: { name: "suggest-topics", concurrencyLimit: 5 } });
    expect(cfg.retry.maxAttempts).toBe(2);
  });

  it("creates a topics run with mode paid and budget 40000, marks it succeeded on ran", async () => {
    h.suggest.mockResolvedValue({ outcome: "ran", inserted: 3 });
    const out = await cfg.run({ siteId, reason: "auto" }, ctx("run_1"));
    expect(out).toMatchObject({ outcome: "ran", inserted: 3 });
    const [row] = await topicsRuns();
    expect(row).toMatchObject({ siteId, mode: "paid", tokenBudget: 40_000, status: "succeeded", triggerRunId: "run_1", claimedBy: "run_1" });
    expect(row.startedAt).toBeInstanceOf(Date);
    expect(row.finishedAt).toBeInstanceOf(Date);
    const opts = h.suggest.mock.calls[0][1];
    expect(opts).toMatchObject({ siteId, accountId: "acct", runId: row.id, model: null });
    expect(opts.budget.remaining).toBe(40_000);
  });

  it("marks the run failed with the fixed copy on no_key / over_cap", async () => {
    for (const outcome of ["no_key", "over_cap"] as const) {
      h.suggest.mockResolvedValueOnce({ outcome, inserted: 0 });
      await cfg.run({ siteId, reason: "manual" }, ctx(`run_${outcome}`));
      const [row] = await h.db.select().from(runs).where(eq(runs.triggerRunId, `run_${outcome}`));
      expect(row).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY[outcome], internalError: `topics: ${outcome}` });
      expect(row.finishedAt).toBeInstanceOf(Date);
    }
  });

  it("a retry reuses the run row; onFailure marks it failed with the fixed copy", async () => {
    h.suggest.mockRejectedValueOnce(Object.assign(new Error("db blip"), { code: "ECONNRESET" }));
    await expect(cfg.run({ siteId, reason: "auto" }, ctx("run_r"))).rejects.toThrow();
    h.suggest.mockRejectedValueOnce(new Error("secret detail"));
    await expect(cfg.run({ siteId, reason: "auto" }, ctx("run_r", 2))).rejects.toBeInstanceOf(h.Abort);
    await cfg.onFailure({ payload: { siteId, reason: "auto" }, ctx: { run: { id: "run_r" } } });
    const rows = await topicsRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });
    expect(rows[0].internalError).not.toContain("secret detail");
  });

  it("onFailure leaves a finished topics run alone", async () => {
    h.suggest.mockResolvedValue({ outcome: "ran", inserted: 0 });
    await cfg.run({ siteId, reason: "auto" }, ctx("run_ok"));
    await cfg.onFailure({ payload: { siteId, reason: "auto" }, ctx: { run: { id: "run_ok" } } });
    const [row] = await topicsRuns();
    expect(row.status).toBe("succeeded");
  });

  it("a stored key that can't be decrypted logs its error name only and passes no model", async () => {
    await h.db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "not-a-real-ciphertext-sk-secret", keyLast4: "cret", validatedAt: new Date() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.suggest.mockResolvedValue({ outcome: "no_key", inserted: 0 });
    await cfg.run({ siteId, reason: "auto" }, ctx("run_k"));
    expect(h.suggest.mock.calls[0][1].model).toBeNull();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret");
    warn.mockRestore();
  });

  it("skips a paused site without a run row", async () => {
    await h.db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const out = await cfg.run({ siteId, reason: "auto" }, ctx("run_p"));
    expect(out).toEqual({ skipped: "paused" });
    expect(h.suggest).not.toHaveBeenCalled();
    expect(await topicsRuns()).toHaveLength(0);
  });

  it("aborts on an invalid payload", async () => {
    for (const p of [{ siteId: "x", reason: "auto" }, { siteId, reason: "bogus" }, null]) {
      await expect(cfg.run(p, ctx("r"))).rejects.toBeInstanceOf(h.Abort);
    }
    expect(await topicsRuns()).toHaveLength(0);
  });
});
