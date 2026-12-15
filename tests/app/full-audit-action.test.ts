import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { aiCredentials, freeAuditClaims, platformSpendDaily, runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/free-audit/enqueue", () => ({ enqueueAuditRunFromWeb: enqueue }));

import { runFullAudit } from "@/app/(app)/sites/[siteId]/loop/audit-actions";
import { BETA_SAMPLE_SIZE, estimateAuditTokens, estimateAuditTokenSplit } from "@/lib/audit/estimate";
import { estimateCostUsd } from "@/lib/ai/prices";
import { buildFullAuditState, startPaidAudit } from "@/lib/dashboard/full-audit";
import { REAPED_NON_FREE_MESSAGE, reapStuckRuns } from "@/lib/free-audit/reaper";

let db: Db;
let siteId: string;
const loop = (q: string) => `REDIRECT:/sites/${siteId}/loop?audit=${q}`;
const addKey = (cap: number | null = null, model = "claude-sonnet-5-5") =>
  db.insert(aiCredentials).values({
    accountId: "acct",
    provider: "anthropic",
    model,
    keyEnc: encryptSecret("sk-ant-owner-key-123456789"),
    keyLast4: "6789",
    monthlyTokenCap: cap,
    validatedAt: new Date(),
  });
const allRuns = () => db.select().from(runs);

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  enqueue.mockReset();
  enqueue.mockResolvedValue(undefined);
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com/", domain: "example.com" }).returning();
  siteId = s.id;
});

describe("runFullAudit", () => {
  it("creates one paid audit at the Ruling P7 budget, hands it off and opens its progress page", async () => {
    await addKey();
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`^REDIRECT:/sites/${siteId}/audits/[0-9a-f-]{36}$`));
    const rows = await allRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ siteId, type: "audit", mode: "paid", status: "queued", tokenBudget: estimateAuditTokens(BETA_SAMPLE_SIZE), spendReserved: false });
    expect(enqueue).toHaveBeenCalledWith(rows[0].id);
    // Never the platform's spend or the free-audit claims.
    expect(await db.select().from(platformSpendDaily)).toHaveLength(0);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("a crash between creating the run and handing it off is found by the reaper: retried once, then failed, and the site is free again", async () => {
    await addKey(estimateAuditTokens(BETA_SAMPLE_SIZE));
    const started = new Date("2026-12-14T10:00:00Z");
    // The server died right after the insert: no hand-off, no failUnstartedAudit.
    const decision = await startPaidAudit(db, { siteId, accountId: "acct", now: started });
    expect(decision.kind).toBe("started");
    const [row] = await allRuns();
    expect(row).toMatchObject({ status: "queued", triggerRunId: null, enqueuedAt: started });
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("in_progress"));

    const requeue = vi.fn(async () => {});
    const reap = (minutes: number) =>
      reapStuckRuns({ db, now: new Date(started.getTime() + minutes * 60_000), retrieveTriggerRun: async () => null, enqueue: requeue, notify: async () => {} });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await reap(5)).toEqual({ requeued: [], failed: [] }); // a hand-off may still be under way
    expect(await reap(11)).toEqual({ requeued: [row.id], failed: [] });
    expect(requeue).toHaveBeenCalledWith(row.id);
    expect(await reap(12)).toEqual({ requeued: [], failed: [row.id] });
    expect((await allRuns())[0]).toMatchObject({ status: "failed", error: REAPED_NON_FREE_MESSAGE });
    // Neither the site nor the monthly cap is held any more.
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`REDIRECT:/sites/${siteId}/audits/`));
  });

  it("no key: refused before any run exists", async () => {
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("no_key"));
    expect(await allRuns()).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a second click while the first is queued or running is refused", async () => {
    await addKey();
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`REDIRECT:/sites/${siteId}/audits/`));
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("in_progress"));
    await db.update(runs).set({ status: "running" });
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("in_progress"));
    expect(await allRuns()).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    // Once it has finished, another may start.
    await db.update(runs).set({ status: "succeeded" });
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`REDIRECT:/sites/${siteId}/audits/`));
    expect(await allRuns()).toHaveLength(2);
  });

  it("an audit of any mode in progress blocks it (e.g. the beta audit from adding the site)", async () => {
    await addKey();
    await db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "queued", tokenBudget: 1 });
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("in_progress"));
    expect(await allRuns()).toHaveLength(1);
  });

  it("two clicks at once create one run", async () => {
    await addKey();
    const results = await Promise.allSettled([runFullAudit(siteId), runFullAudit(siteId)]);
    const messages = results.map((r) => (r.status === "rejected" ? String((r.reason as Error).message) : "resolved"));
    expect(messages.filter((m) => m.includes("/audits/"))).toHaveLength(1);
    expect(messages).toContain(loop("in_progress"));
    expect(await allRuns()).toHaveLength(1);
  });

  it("refused when this month's usage plus the estimate goes over the monthly cap", async () => {
    const estimate = estimateAuditTokens(BETA_SAMPLE_SIZE);
    await addKey(estimate + 1_000);
    await db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "succeeded", tokenBudget: 5_000, tokensUsed: 1_001, startedAt: new Date() });
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("over_cap"));
    expect((await allRuns()).filter((r) => r.type === "audit")).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("back-to-back clicks across sites never commit more than the cap (queued runs count)", async () => {
    const estimate = estimateAuditTokens(BETA_SAMPLE_SIZE);
    await addKey(Math.floor(estimate * 2.5));
    const ids = [siteId];
    for (const d of ["b.example", "c.example"]) {
      const [s] = await db.insert(sites).values({ accountId: "acct", url: `https://${d}/`, domain: d }).returning();
      ids.push(s.id);
    }
    const outcomes: string[] = [];
    for (const id of ids) outcomes.push(await runFullAudit(id).then(() => "resolved", (e: Error) => e.message));
    expect(outcomes.filter((m) => m.includes("/audits/"))).toHaveLength(2);
    expect(outcomes[2]).toBe(`REDIRECT:/sites/${ids[2]}/loop?audit=over_cap`);
    expect(await allRuns()).toHaveLength(2);
  });

  it("a stored key that can't be decrypted counts as no key: refused, no run", async () => {
    await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "garbage", keyLast4: "abcd", validatedAt: new Date() });
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("no_key"));
    expect(await allRuns()).toHaveLength(0);
    expect((await buildFullAuditState(db, siteId, new Date())).hasKey).toBe(false);
  });

  it("allowed right at the cap", async () => {
    const estimate = estimateAuditTokens(BETA_SAMPLE_SIZE);
    await addKey(estimate + 1_000);
    await db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "succeeded", tokenBudget: 5_000, tokensUsed: 1_000, startedAt: new Date() });
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`REDIRECT:/sites/${siteId}/audits/`));
  });

  it("a failed hand-off fails the run with fixed copy (so it never blocks the site) and logs the error name only", async () => {
    await addKey();
    enqueue.mockRejectedValue(new Error("tr_secret_token"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runFullAudit(siteId)).rejects.toThrow(loop("not_started"));
    const [row] = await allRuns();
    expect(row).toMatchObject({ status: "failed", error: "This audit could not start. Nothing was charged." });
    expect(spy.mock.calls.flat().join(" ")).not.toContain("tr_secret_token");
    spy.mockRestore();
    enqueue.mockResolvedValue(undefined);
    await expect(runFullAudit(siteId)).rejects.toThrow(new RegExp(`REDIRECT:/sites/${siteId}/audits/`));
  });

  it("non-owner gets 404, non-beta owner goes back to the locked tab, signed-out to sign-in; nothing created", async () => {
    await addKey();
    state.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    await expect(runFullAudit(siteId)).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(runFullAudit(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop`);
    state.user = null;
    await expect(runFullAudit(siteId)).rejects.toThrow("REDIRECT:/sign-in");
    expect(await allRuns()).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("runFullAudit on a paused site", () => {
  it("is refused like Run now (?loop=paused); nothing created", async () => {
    await addKey();
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(runFullAudit(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop?loop=paused`);
    expect(await allRuns()).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("buildFullAuditState (estimate shown first)", () => {
  it("no key", async () => {
    expect(await buildFullAuditState(db, siteId, new Date())).toMatchObject({ hasKey: false, inProgress: null });
  });

  it("tokens and cost at the owner's model price", async () => {
    await addKey();
    const split = estimateAuditTokenSplit(BETA_SAMPLE_SIZE);
    const s = await buildFullAuditState(db, siteId, new Date());
    expect(s).toMatchObject({ hasKey: true, overCap: false, inProgress: null, tokens: split.input + split.output });
    expect(s.costUsd).toBe(estimateCostUsd("claude-sonnet-5-5", split.input, split.output));
    expect(s.costUsd).toBeGreaterThan(0);
  });

  it("unknown model price: tokens only, cost null (never invented)", async () => {
    await addKey(null, "some-unpriced-model");
    const s = await buildFullAuditState(db, siteId, new Date());
    expect(s.tokens).toBe(estimateAuditTokens(BETA_SAMPLE_SIZE));
    expect(s.costUsd).toBeNull();
  });

  it("reports an audit in progress and an over-cap estimate", async () => {
    await addKey(10);
    const [r] = await db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "running", tokenBudget: 1 }).returning();
    const s = await buildFullAuditState(db, siteId, new Date());
    expect(s).toMatchObject({ overCap: true, inProgress: { runId: r.id } });
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, r.id));
    expect((await buildFullAuditState(db, siteId, new Date())).inProgress).toBeNull();
  });
});
