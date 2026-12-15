import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  build: vi.fn(),
  trigger: vi.fn(),
  Abort: class AbortTaskRunError extends Error {},
}));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: h.Abort,
  idempotencyKeys: { create: async (key: string) => `idem:${key}` },
  tasks: { trigger: h.trigger },
}));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/articles/voice", () => ({ buildVoice: h.build }));

import { enqueueBuildVoice } from "@/lib/articles/enqueue";
import { buildVoiceTask, VOICE_FAILED_COPY } from "@/trigger/build-voice";

type Cfg = {
  id: string;
  maxDuration: number;
  queue: { name: string; concurrencyLimit: number };
  retry: { maxAttempts: number };
  run: (p: unknown, ctx: { ctx: { run: { id: string } } }) => Promise<unknown>;
  onFailure: (a: { payload: unknown; ctx: { run: { id: string } } }) => Promise<void>;
};
const cfg = buildVoiceTask as unknown as Cfg;
const ctx = (id: string) => ({ ctx: { run: { id } } });
let siteId: string;
const voiceRuns = () => h.db.select().from(runs).where(eq(runs.type, "voice"));

beforeEach(async () => {
  h.db = await createTestDb();
  h.build.mockReset();
  h.trigger.mockReset();
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

describe("build-voice task", () => {
  it("has its id, queue and retry", () => {
    expect(cfg).toMatchObject({ id: "build-voice", queue: { name: "build-voice", concurrencyLimit: 5 } });
    expect(cfg.retry.maxAttempts).toBe(2);
  });

  it("creates a paid voice run with budget 30000 and marks it succeeded on built", async () => {
    h.build.mockResolvedValue("built");
    expect(await cfg.run({ siteId }, ctx("run_1"))).toEqual({ outcome: "built" });
    const [row] = await voiceRuns();
    expect(row).toMatchObject({ siteId, mode: "paid", tokenBudget: 30_000, status: "succeeded", triggerRunId: "run_1" });
    expect(h.build.mock.calls[0][1].budget.remaining).toBe(30_000);
  });

  it("too_little_text counts as succeeded; no_key fails with fixed copy", async () => {
    h.build.mockResolvedValueOnce("too_little_text");
    await cfg.run({ siteId }, ctx("run_a"));
    h.build.mockResolvedValueOnce("no_key");
    await cfg.run({ siteId }, ctx("run_b"));
    const [a] = await h.db.select().from(runs).where(eq(runs.triggerRunId, "run_a"));
    const [b] = await h.db.select().from(runs).where(eq(runs.triggerRunId, "run_b"));
    expect(a.status).toBe("succeeded");
    expect(b).toMatchObject({ status: "failed", error: VOICE_FAILED_COPY.no_key, internalError: "voice: no_key" });
  });

  it("a retry reuses the run row; onFailure marks it failed", async () => {
    h.build.mockRejectedValueOnce(Object.assign(new Error("db blip"), { code: "ECONNRESET" }));
    await expect(cfg.run({ siteId }, ctx("run_r"))).rejects.toThrow();
    h.build.mockRejectedValueOnce(new Error("secret detail"));
    await expect(cfg.run({ siteId }, ctx("run_r"))).rejects.toBeInstanceOf(h.Abort);
    await cfg.onFailure({ payload: { siteId }, ctx: { run: { id: "run_r" } } });
    const rows = await voiceRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: VOICE_FAILED_COPY.failed });
    expect(rows[0].internalError).not.toContain("secret detail");
  });

  it("passes a rebuild flag to buildVoice as replaceVoice (and not otherwise)", async () => {
    h.build.mockResolvedValue("built");
    await cfg.run({ siteId }, ctx("run_n"));
    await cfg.run({ siteId, rebuild: true }, ctx("run_y"));
    expect(h.build.mock.calls[0][1].replaceVoice).toBe(false);
    expect(h.build.mock.calls[1][1].replaceVoice).toBe(true);
    await expect(cfg.run({ siteId, rebuild: "yes" }, ctx("run_bad"))).rejects.toBeInstanceOf(h.Abort);
  });

  it("aborts on an invalid payload", async () => {
    await expect(cfg.run({ siteId: "x" }, ctx("r"))).rejects.toBeInstanceOf(h.Abort);
    expect(await voiceRuns()).toHaveLength(0);
  });
});

describe("enqueueBuildVoice", () => {
  it("triggers build-voice with a global one-hour idempotency key", async () => {
    await enqueueBuildVoice(siteId, "voice:1");
    expect(h.trigger).toHaveBeenCalledWith("build-voice", { siteId }, { idempotencyKey: "idem:voice:1", idempotencyKeyTTL: "1h" });
  });

  it("a rebuild carries the rebuild flag in the payload", async () => {
    await enqueueBuildVoice(siteId, "build-voice:x:rebuild:1", { rebuild: true });
    expect(h.trigger).toHaveBeenCalledWith("build-voice", { siteId, rebuild: true }, { idempotencyKey: "idem:build-voice:x:rebuild:1", idempotencyKeyTTL: "1h" });
  });
});
