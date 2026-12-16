import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, runs, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  propose: vi.fn(),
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
vi.mock("@/lib/queue/propose", () => ({ proposeChanges: h.propose }));

import { enqueueProposals, proposeAfterRun } from "@/lib/queue/enqueue";
import { PROPOSAL_FAILED_MESSAGE, proposeChangesTask } from "@/trigger/propose-changes";

type Cfg = {
  id: string;
  maxDuration: number;
  run: (p: unknown, ctx: { ctx: { run: { id: string }; attempt: { number: number } } }) => Promise<unknown>;
  onFailure: (a: { payload: unknown; ctx: { run: { id: string } } }) => Promise<void>;
};
const cfg = proposeChangesTask as unknown as Cfg;
let siteId: string;
let sourceRunId: string;

beforeEach(async () => {
  h.db = await createTestDb();
  h.propose.mockReset();
  h.trigger.mockReset();
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
  const [r] = await h.db.insert(runs).values({ siteId, type: "daily", mode: "beta", status: "succeeded", tokenBudget: 0, localDate: "2026-12-13" }).returning();
  sourceRunId = r.id;
  vi.stubEnv("HUI_BETA_EMAILS", "owner@shop.example");
});

describe("propose-changes task", () => {
  it("records a proposal run (paid, 120k budget) and runs the proposals", async () => {
    h.propose.mockResolvedValue({ created: ["a"], autoApproved: [], verified: { applied: 0, reopened: 0 }, ai: null });
    expect(cfg.id).toBe("propose-changes");
    expect(cfg.maxDuration).toBe(900);
    const out = await cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_1" }, attempt: { number: 1 } } });
    expect(out).toMatchObject({ created: 1 });
    const [row] = await h.db.select().from(runs).where(eq(runs.type, "proposal"));
    expect(row).toMatchObject({ siteId, mode: "paid", tokenBudget: 120_000, status: "succeeded", triggerRunId: "run_1" });
    expect(row.startedAt).toBeInstanceOf(Date);
    expect(h.propose.mock.calls[0][1]).toEqual({ siteId, sourceRunId, proposalRunId: row.id });
  });

  it("a retry reuses the run row; a final failure marks it failed with fixed copy", async () => {
    h.propose.mockRejectedValueOnce(Object.assign(new Error("db blip"), { code: "ECONNRESET" }));
    await expect(cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_2" }, attempt: { number: 1 } } })).rejects.toThrow();
    h.propose.mockRejectedValueOnce(new Error("secret detail"));
    await expect(cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_2" }, attempt: { number: 2 } } })).rejects.toBeInstanceOf(h.Abort);
    await cfg.onFailure({ payload: { siteId, sourceRunId }, ctx: { run: { id: "run_2" } } });
    const rows = await h.db.select().from(runs).where(eq(runs.type, "proposal"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: PROPOSAL_FAILED_MESSAGE });
    expect(rows[0].internalError).not.toContain("secret detail");
  });

  it("hands proposeChanges an AI proposer on the owner's key: none stored → no_key, no calls", async () => {
    h.propose.mockImplementation(async (_db: unknown, args: { proposalRunId: string }, deps: { ai?: { propose: (ctx: unknown) => Promise<unknown> } }) => {
      expect(deps.ai).toBeDefined();
      const out = await deps.ai!.propose({ siteId, accountId: "acct", siteUrl: "https://shop.example/", sourceRunId, proposalRunId: args.proposalRunId, findings: [{ code: "MISSING_TITLE", url: "https://shop.example/a", evidence: {} }], snapshots: [], connector: {} });
      return { created: [], autoApproved: [], verified: { applied: 0, reopened: 0 }, ai: (out as { outcome: string }).outcome };
    });
    const out = await cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_ai" }, attempt: { number: 1 } } });
    expect(out).toMatchObject({ ai: "no_key" });
  });

  it("a stored key that can't be decrypted logs its error name only and makes no calls", async () => {
    await h.db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "not-a-real-ciphertext-sk-secret", keyLast4: "cret", validatedAt: new Date() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.propose.mockImplementation(async (_db: unknown, args: { proposalRunId: string }, deps: { ai?: { propose: (ctx: unknown) => Promise<unknown> } }) => {
      const out = await deps.ai!.propose({ siteId, accountId: "acct", siteUrl: "https://shop.example/", sourceRunId, proposalRunId: args.proposalRunId, findings: [], snapshots: [], connector: {} });
      return { created: [], autoApproved: [], verified: { applied: 0, reopened: 0 }, ai: (out as { outcome: string }).outcome };
    });
    const out = await cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_ai2" }, attempt: { number: 1 } } });
    expect(out).toMatchObject({ ai: "no_key" });
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret");
    warn.mockRestore();
  });

  it("refuses a malformed payload", async () => {
    await expect(cfg.run({ siteId: "x" }, { ctx: { run: { id: "r" }, attempt: { number: 1 } } })).rejects.toBeInstanceOf(h.Abort);
  });

  it("a paused site ends cleanly with no proposal run and no proposals", async () => {
    await h.db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const out = await cfg.run({ siteId, sourceRunId }, { ctx: { run: { id: "run_p" }, attempt: { number: 1 } } });
    expect(out).toEqual({ skipped: "paused" });
    expect(h.propose).not.toHaveBeenCalled();
    expect(await h.db.select().from(runs).where(eq(runs.type, "proposal"))).toHaveLength(0);
  });
});

describe("enqueueing proposals after a run", () => {
  it("uses the propose:{sourceRunId} idempotency key", async () => {
    await enqueueProposals(siteId, sourceRunId);
    expect(h.trigger).toHaveBeenCalledWith("propose-changes", { siteId, sourceRunId }, { idempotencyKey: `idem:propose:${sourceRunId}` });
  });

  it("after a succeeded daily run of a beta owner", async () => {
    const trigger = vi.fn(async () => {});
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(true);
    expect(trigger).toHaveBeenCalledWith(siteId, sourceRunId);
  });

  it("after a succeeded beta or paid audit, never a free one", async () => {
    const trigger = vi.fn(async () => {});
    for (const mode of ["beta", "paid", "free"] as const) {
      const [r] = await h.db.insert(runs).values({ siteId, type: "audit", mode, status: "succeeded", tokenBudget: 1 }).returning();
      expect(await proposeAfterRun(h.db, r.id, trigger)).toBe(mode !== "free");
    }
  });

  it("not for a failed run or a non-beta owner", async () => {
    const trigger = vi.fn(async () => {});
    const [failed] = await h.db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "failed", tokenBudget: 1 }).returning();
    expect(await proposeAfterRun(h.db, failed.id, trigger)).toBe(false);
    vi.stubEnv("HUI_BETA_EMAILS", "someone@else.example");
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("for a subscriber who is not on the beta list", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    await h.db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const trigger = vi.fn(async () => {});
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(true);
  });

  it("a Shopify-paid site of an account with no Stripe plan gets proposals", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    const trigger = vi.fn(async () => {});
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(false);
    await h.db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active" });
    await h.db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(true);
  });

  it("never for a paused site", async () => {
    await h.db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const trigger = vi.fn(async () => {});
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("a failed hand-off never throws and logs the error name only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const trigger = vi.fn(async () => {
      throw new Error("token tr_secret");
    });
    expect(await proposeAfterRun(h.db, sourceRunId, trigger)).toBe(false);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("tr_secret");
    warn.mockRestore();
  });
});
