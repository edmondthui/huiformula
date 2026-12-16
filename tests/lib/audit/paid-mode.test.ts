import { randomBytes } from "node:crypto";
import type { generateText } from "ai";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, freeAuditClaims, platformSpendDaily, runs, runSteps, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  trigger: vi.fn(),
  crawl: vi.fn(),
  getFreeTierConfig: vi.fn(),
  getModel: vi.fn(),
  topicsAfterRun: vi.fn(async () => false),
  Abort: class AbortTaskRunError extends Error {},
}));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  metadata: { set: () => {} },
  AbortTaskRunError: h.Abort,
  idempotencyKeys: { create: async (key: string) => `idem:${key}` },
  tasks: { trigger: h.trigger },
}));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/crawl/crawler", () => ({ crawlSite: h.crawl }));
vi.mock("@/lib/topics/enqueue", async (orig) => ({
  ...(await orig<typeof import("@/lib/topics/enqueue")>()),
  topicsAfterRun: h.topicsAfterRun,
}));
vi.mock("@/lib/ai/providers", async (orig) => ({
  ...(await orig<typeof import("@/lib/ai/providers")>()),
  getFreeTierConfig: h.getFreeTierConfig,
  getModel: h.getModel,
}));

import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { BETA_SAMPLE_SIZE, estimateAuditTokens, estimateAuditTokenSplit } from "@/lib/audit/estimate";
import { NO_KEY_AUDIT_MESSAGE, PAID_AUDIT_TOKEN_BUDGET, auditStepRecorder } from "@/lib/audit/paid";
import { executeAudit, isSupportedRunMode } from "@/lib/audit/pipeline";
import { monthlyTokensCommitted } from "@/lib/ai/credentials";
import { displayRunStatus, isSkippedRun, PAUSED_RUN_MESSAGE } from "@/lib/daily/run-display";
import { auditRun } from "@/trigger/audit";

type TaskCfg = {
  run: (p: { runId: string }, ctx: { ctx: { run: { id: string }; attempt: { number: number } } }) => Promise<unknown>;
};
const task = auditRun as unknown as TaskCfg;
const O = "https://shop.example";
const OWNER_KEY = "sk-ant-owner-key-123456789";
const ctx = (id = "trig_1") => ({ ctx: { run: { id }, attempt: { number: 1 } } });

/** A blocked crawl: the run succeeds with no AI calls, so the model is never used. */
const blockedCrawl = () => ({
  startUrl: `${O}/`,
  origin: O,
  pages: [],
  robotsTxt: { found: true, raw: null, blocksAll: false, blockedAiCrawlers: [] },
  sitemap: { found: false, urls: [], errors: [] },
  llmsTxt: { found: false },
  skipped: [],
  blocked: true,
  httpsRedirect: true,
  stats: { fetches: 0, notModified: 0, bytes: 0 },
  validators: new Map(),
  reused: new Set(),
});

let siteId: string;
const addKey = (cap: number | null = null) =>
  h.db.insert(aiCredentials).values({
    accountId: "acct",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    keyEnc: encryptSecret(OWNER_KEY),
    keyLast4: OWNER_KEY.slice(-4),
    monthlyTokenCap: cap,
    validatedAt: new Date(),
  });
const addRun = async (mode: "free" | "beta" | "paid") =>
  (await h.db.insert(runs).values({ siteId, type: "audit", mode, tokenBudget: PAID_AUDIT_TOKEN_BUDGET }).returning())[0].id;
const getRun = async (id: string) => (await h.db.select().from(runs).where(eq(runs.id, id)))[0];

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "owner@shop.example");
  h.db = await createTestDb();
  h.trigger.mockReset();
  h.trigger.mockResolvedValue({ id: "propose_1" });
  h.crawl.mockReset();
  h.crawl.mockImplementation(async () => blockedCrawl());
  h.getFreeTierConfig.mockReset();
  h.getFreeTierConfig.mockReturnValue({ provider: "anthropic", apiKey: "sk-hui-free-key", model: "hui-model" });
  h.getModel.mockReset();
  h.getModel.mockReturnValue("model" as never);
  h.topicsAfterRun.mockClear();
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: `${O}/`, domain: "shop.example" }).returning();
  siteId = s.id;
});

describe("paid audit budget (Ruling P7)", () => {
  it("is the beta sample size estimate, and its split adds up", () => {
    expect(PAID_AUDIT_TOKEN_BUDGET).toBe(estimateAuditTokens(BETA_SAMPLE_SIZE));
    const split = estimateAuditTokenSplit(BETA_SAMPLE_SIZE);
    expect(split.input + split.output).toBe(PAID_AUDIT_TOKEN_BUDGET);
    expect(split.output).toBeGreaterThan(0);
    expect(split.input).toBeGreaterThan(0);
  });
  it("the worker accepts paid runs now", () => {
    expect(isSupportedRunMode("paid")).toBe(true);
  });
});

describe("audit-run worker, paid mode", () => {
  it("uses the owner's key (never HUI's free-tier config) and hands the run to proposals on success", async () => {
    await addKey();
    const runId = await addRun("paid");
    await task.run({ runId }, ctx());
    expect(h.getFreeTierConfig).not.toHaveBeenCalled();
    expect(h.getModel).toHaveBeenCalledTimes(1);
    // An owner's key is always marked for the guarded fetch (final review I3).
    expect(h.getModel).toHaveBeenCalledWith({ provider: "anthropic", apiKey: OWNER_KEY, model: "claude-sonnet-5-5", guardBaseUrl: true });
    expect(await getRun(runId)).toMatchObject({ status: "succeeded", spendReserved: false, spendDay: null });
    expect(h.crawl).toHaveBeenCalledWith(`${O}/`, expect.objectContaining({ maxPages: 100 }));
    expect(h.trigger).toHaveBeenCalledWith("propose-changes", { siteId, sourceRunId: runId }, { idempotencyKey: `idem:propose:${runId}` });
    expect(await h.db.select().from(platformSpendDaily)).toHaveLength(0);
    expect(await h.db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("a paying owner with no key: runs on HUI's key", async () => {
    const runId = await addRun("paid");
    await task.run({ runId }, ctx());
    expect(h.getModel).toHaveBeenCalledWith({ provider: "anthropic", apiKey: "sk-hui-free-key", model: "hui-model" });
    expect(await getRun(runId)).toMatchObject({ status: "succeeded", spendReserved: false });
    expect(await h.db.select().from(platformSpendDaily)).toHaveLength(0);
  });

  it("an owner paying only through the site's Shopify store, with no key: runs on HUI's key", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    const runId = await addRun("paid");
    const [run] = await h.db.select({ siteId: runs.siteId }).from(runs).where(eq(runs.id, runId));
    await h.db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await h.db.insert(connections).values({ siteId: run.siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    await task.run({ runId }, ctx());
    expect(h.getModel).toHaveBeenCalledWith({ provider: "anthropic", apiKey: "sk-hui-free-key", model: "hui-model" });
    expect(await getRun(runId)).toMatchObject({ status: "succeeded" });
  });

  it("a paying owner with no key, HUI's key not configured: fails with the no-key copy", async () => {
    h.getFreeTierConfig.mockImplementation(() => {
      throw new Error("HUI_FREE_PROVIDER must be one of: ...");
    });
    const runId = await addRun("paid");
    await expect(task.run({ runId }, ctx())).rejects.toBeInstanceOf(h.Abort);
    expect(await getRun(runId)).toMatchObject({ status: "failed", error: NO_KEY_AUDIT_MESSAGE });
    expect(h.getModel).not.toHaveBeenCalled();
    expect(h.crawl).not.toHaveBeenCalled();
  });

  it("no key and no paid access: fails the run with the exact copy, crawls nothing, never falls back to HUI's key", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    const runId = await addRun("paid");
    await expect(task.run({ runId }, ctx())).rejects.toBeInstanceOf(h.Abort);
    expect(await getRun(runId)).toMatchObject({ status: "failed", error: NO_KEY_AUDIT_MESSAGE });
    expect(NO_KEY_AUDIT_MESSAGE).toBe("Add your AI key to run a full audit.");
    expect(h.getModel).not.toHaveBeenCalled();
    expect(h.crawl).not.toHaveBeenCalled();
    expect(h.trigger).not.toHaveBeenCalled();
    expect(await h.db.select().from(platformSpendDaily)).toHaveLength(0);
  });

  it("a stored key that can't be decrypted is treated as no key; the error never carries key text", async () => {
    await h.db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "garbage-sk-secret", keyLast4: "cret", validatedAt: new Date() });
    const runId = await addRun("paid");
    await expect(task.run({ runId }, ctx())).rejects.toBeInstanceOf(h.Abort);
    const run = await getRun(runId);
    expect(run).toMatchObject({ status: "failed", error: NO_KEY_AUDIT_MESSAGE });
    expect(`${run.error} ${run.internalError}`).not.toContain("secret");
    expect(h.getFreeTierConfig).not.toHaveBeenCalled();
  });

  it("re-checks the monthly cap before any work: over it, the run fails with fixed copy", async () => {
    await addKey(PAID_AUDIT_TOKEN_BUDGET + 500);
    // Another paid run is in flight with 1,000 tokens left to spend.
    await h.db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "running", tokenBudget: 1_000, startedAt: new Date() });
    const runId = await addRun("paid");
    await expect(task.run({ runId }, ctx())).rejects.toBeInstanceOf(h.Abort);
    expect(await getRun(runId)).toMatchObject({ status: "failed", error: "This audit would go over your monthly token limit." });
    expect(h.crawl).not.toHaveBeenCalled();
    expect(h.getModel).not.toHaveBeenCalled();
  });

  it("at the cap (its own budget counted once) it runs", async () => {
    await addKey(PAID_AUDIT_TOKEN_BUDGET + 1_000);
    await h.db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "running", tokenBudget: 1_000, startedAt: new Date() });
    const runId = await addRun("paid");
    await task.run({ runId }, ctx());
    expect(await getRun(runId)).toMatchObject({ status: "succeeded" });
  });

  it("beta runs keep HUI's own key even when the owner has one", async () => {
    await addKey();
    const runId = await addRun("beta");
    await task.run({ runId }, ctx());
    expect(h.getFreeTierConfig).toHaveBeenCalled();
    expect(h.getModel).toHaveBeenCalledWith({ provider: "anthropic", apiKey: "sk-hui-free-key", model: "hui-model" });
    expect(await getRun(runId)).toMatchObject({ status: "succeeded" });
  });
});

describe("audit-run worker hands the run to topic suggestions", () => {
  it("calls topicsAfterRun with the run id after a succeeded audit", async () => {
    await addKey();
    const runId = await addRun("paid");
    await task.run({ runId }, ctx());
    expect(await getRun(runId)).toMatchObject({ status: "succeeded" });
    expect(h.topicsAfterRun).toHaveBeenCalledTimes(1);
    expect(h.topicsAfterRun).toHaveBeenCalledWith(h.db, runId);
  });

  it("does not call it when the run is skipped because the site is paused", async () => {
    await addKey();
    const runId = await addRun("paid");
    await h.db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    expect(await task.run({ runId }, ctx())).toEqual({ skipped: "paused" });
    expect(h.topicsAfterRun).not.toHaveBeenCalled();
  });

  it("does not call it when the audit fails (no key)", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    const runId = await addRun("paid");
    await expect(task.run({ runId }, ctx())).rejects.toBeInstanceOf(h.Abort);
    expect(h.topicsAfterRun).not.toHaveBeenCalled();
  });
});

describe("audit-run worker, paused site (over the plan's site limit)", () => {
  const pause = () => h.db.update(sites).set({ pausedAt: new Date("2026-12-14T09:00:00Z") }).where(eq(sites.id, siteId));

  it("a paid audit queued before the pause is skipped cleanly: no crawl, no AI, no proposals, no retry, budget released", async () => {
    await addKey(PAID_AUDIT_TOKEN_BUDGET * 3);
    const runId = await addRun("paid");
    expect(await monthlyTokensCommitted(h.db, "acct", new Date())).toBe(PAID_AUDIT_TOKEN_BUDGET);
    await pause();
    expect(await task.run({ runId }, ctx())).toEqual({ skipped: "paused" });
    const run = await getRun(runId);
    expect(run).toMatchObject({ status: "succeeded", error: PAUSED_RUN_MESSAGE, internalError: null, tokensUsed: 0, startedAt: null });
    expect(run.finishedAt).not.toBeNull();
    expect(isSkippedRun(run)).toBe(true);
    expect(displayRunStatus(run)).toBe("skipped");
    expect(h.crawl).not.toHaveBeenCalled();
    expect(h.getModel).not.toHaveBeenCalled();
    expect(h.trigger).not.toHaveBeenCalled();
    expect(await h.db.select().from(runSteps)).toHaveLength(0);
    // Its budget no longer counts against the owner's monthly cap.
    expect(await monthlyTokensCommitted(h.db, "acct", new Date())).toBe(0);
    // A second delivery does nothing.
    expect(await task.run({ runId }, ctx())).toEqual({ skipped: "paused" });
    expect(h.crawl).not.toHaveBeenCalled();
  });

  it("paused wins over the cap and the key checks: skipped, not failed", async () => {
    await addKey(1);
    const runId = await addRun("paid");
    await pause();
    expect(await task.run({ runId }, ctx())).toEqual({ skipped: "paused" });
    expect(await getRun(runId)).toMatchObject({ status: "succeeded", error: PAUSED_RUN_MESSAGE });
  });

  it("a pause committed after the task's first check still stops the run at its claim", async () => {
    const runId = await addRun("paid");
    await pause();
    const deps = {
      db: h.db,
      crawl: h.crawl,
      fetchCwv: vi.fn(async () => []),
      model: "m" as never,
      recorder: dbStepRecorder(h.db),
      pagespeedKey: null,
      now: () => new Date("2026-12-14T10:00:00Z"),
      claimId: "trig_1",
    };
    expect(await executeAudit(runId, deps)).toBe("paused");
    expect(h.crawl).not.toHaveBeenCalled();
    expect(await getRun(runId)).toMatchObject({ status: "succeeded", error: PAUSED_RUN_MESSAGE, claimedBy: null });
  });

  it("after unpause a new paid audit runs", async () => {
    await addKey();
    await pause();
    const skipped = await addRun("paid");
    await task.run({ runId: skipped }, ctx());
    await h.db.update(sites).set({ pausedAt: null }).where(eq(sites.id, siteId));
    const runId = await addRun("paid");
    await task.run({ runId }, ctx("trig_2"));
    expect(await getRun(runId)).toMatchObject({ status: "succeeded", error: null });
    expect(h.crawl).toHaveBeenCalledTimes(1);
  });
});

describe("paid run steps store fixed error labels only", () => {
  const page = (path: string) => ({
    url: `${O}${path}`,
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: "A decent page title for testing",
    metaDescription: "A description that is long enough to be reasonable for a snippet in search results.",
    canonical: `${O}${path}`,
    robotsMeta: null,
    xRobotsTag: null,
    h1: ["Heading"],
    h2: [],
    h3: [],
    wordCount: 600,
    textSample: "PRIVATE PAGE TEXT",
    internalLinks: [],
    externalLinks: [],
    images: [],
    jsonLd: [],
    hreflang: [],
    lang: "en",
    contentHash: path,
    isHttps: true,
    mixedContent: [],
    truncated: false,
  });
  const failing = vi.fn(async () => {
    throw new Error("provider said: PRIVATE PAGE TEXT with key sk-ant-owner-key-123456789 rejected");
  }) as unknown as typeof generateText;

  async function runWith(mode: "paid" | "beta") {
    const runId = await addRun(mode);
    await executeAudit(runId, {
      db: h.db,
      crawl: vi.fn(async () => ({ ...blockedCrawl(), blocked: false, pages: [page("/"), page("/a")] })) as never,
      fetchCwv: vi.fn(async () => []),
      model: "m" as never,
      recorder: auditStepRecorder(dbStepRecorder(h.db), mode),
      pagespeedKey: null,
      now: () => new Date("2026-12-14T00:00:00Z"),
      generate: failing,
      secrets: [OWNER_KEY],
    });
    return h.db.select().from(runSteps).where(eq(runSteps.runId, runId));
  }

  it("paid: every failed step says only 'AI call failed' (no page text, no key)", async () => {
    const steps = await runWith("paid");
    const failed = steps.filter((s) => s.status === "failed");
    expect(failed.length).toBeGreaterThan(0);
    for (const s of failed) expect(s.error).toBe("AI call failed");
    expect(JSON.stringify(steps)).not.toContain("PRIVATE PAGE TEXT");
  });

  it("beta behavior is unchanged (the sanitized provider text is kept)", async () => {
    const steps = await runWith("beta");
    const failed = steps.filter((s) => s.status === "failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0].error).toContain("provider said");
    expect(failed[0].error).not.toContain(OWNER_KEY);
  });
});
