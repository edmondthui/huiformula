import type { generateText } from "ai";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { executeAudit, failRunMisconfigured, markRunAbandoned, type AuditDeps } from "@/lib/audit/pipeline";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, runs } from "@/lib/db/schema";
import { requestFreeAudit } from "@/lib/free-audit/gate";
import { createTestDb } from "../../helpers/db";

const NOW = new Date("2026-12-12T10:00:00Z");
const O = "https://example.com";
let db: Db;

function ask(userId = "u1", rawUrl = "example.com", ip = "1.1.1.1") {
  return requestFreeAudit({ db, user: { id: userId, emailVerified: true }, rawUrl, ip, now: NOW, dailyTokenCap: 10_000_000, enqueue: async () => {} });
}

async function startedRun(userId = "u1", rawUrl = "example.com", ip = "1.1.1.1"): Promise<string> {
  const d = await ask(userId, rawUrl, ip);
  if (d.kind !== "started") throw new Error(`expected started, got ${JSON.stringify(d)}`);
  return d.runId;
}

async function claimOf(runId: string) {
  const [claim] = await db.select().from(freeAuditClaims).where(eq(freeAuditClaims.runId, runId));
  return claim!;
}

function emptyCrawl(over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: `${O}/`,
    origin: O,
    pages: [],
    robotsTxt: { found: true, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: false, urls: [], errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: null,
    stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
    ...over,
  };
}

function deps(crawl: AuditDeps["crawl"], over: Partial<AuditDeps> = {}): AuditDeps {
  return {
    db,
    crawl,
    fetchCwv: vi.fn(async () => []),
    model: "m" as never,
    recorder: dbStepRecorder(db),
    pagespeedKey: null,
    now: () => NOW,
    generate: vi.fn() as unknown as typeof generateText,
    ...over,
  };
}

beforeEach(async () => {
  db = await createTestDb();
});

describe("free audit claim release (R17)", () => {
  it("pipeline failure releases the claim; the same user can request the site again", async () => {
    const runId = await startedRun();
    await expect(executeAudit(runId, deps(vi.fn(async () => Promise.reject(new Error("boom")))))).rejects.toThrow();
    expect((await claimOf(runId)).releasedAt).toEqual(NOW);
    expect((await ask()).kind).toBe("started");
  });

  it("a failure that Trigger will retry keeps the claim", async () => {
    const runId = await startedRun();
    const err = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    await expect(executeAudit(runId, deps(vi.fn(async () => Promise.reject(err)), { isFinalAttempt: false }))).rejects.toThrow();
    expect((await claimOf(runId)).releasedAt).toBeNull();
    expect(await ask("u2")).toEqual({ kind: "denied", reason: "domain_used" });
  });

  it("failRunMisconfigured releases the claim", async () => {
    const runId = await startedRun();
    await failRunMisconfigured(db, runId, () => NOW);
    expect((await claimOf(runId)).releasedAt).toEqual(NOW);
  });

  it("markRunAbandoned releases the claim of a queued/running run but never of a succeeded one", async () => {
    const runId = await startedRun();
    await markRunAbandoned(db, runId, () => NOW);
    expect((await claimOf(runId)).releasedAt).toEqual(NOW);

    const other = await startedRun("u9", "other.com", "9.9.9.9");
    await db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, other));
    await markRunAbandoned(db, other, () => NOW);
    expect((await claimOf(other)).releasedAt).toBeNull();
  });

  it("markRunAbandoned writes the default audit copy, or the one given", async () => {
    const a = await startedRun();
    await markRunAbandoned(db, a, () => NOW);
    expect((await db.select().from(runs).where(eq(runs.id, a)))[0]!.error).toBe("Audit did not complete");

    const b = await startedRun("u8", "daily.com", "8.8.8.8");
    await markRunAbandoned(db, b, () => NOW, "custom copy");
    expect((await db.select().from(runs).where(eq(runs.id, b)))[0]!.error).toBe("custom copy");
  });

  it.each([
    ["blocked by bot protection", emptyCrawl({ blocked: true })],
    ["robots.txt blocks HUIbot", emptyCrawl({ robotsTxt: { found: true, raw: "User-agent: *\nDisallow: /", blocksAll: true, blockedAiCrawlers: [] } })],
    ["no page fetched", emptyCrawl()],
  ])("a no-evidence report (%s) releases the claim", async (_label, crawl) => {
    const runId = await startedRun();
    await executeAudit(runId, deps(vi.fn(async () => crawl)));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect((await claimOf(runId)).releasedAt).toEqual(NOW);
    expect((await ask()).kind).toBe("started");
  });

  it("released claims still count toward the per-IP daily limit", async () => {
    for (const [i, site] of ["a.com", "b.com", "c.com"].entries()) {
      const runId = await startedRun(`u${i}`, site);
      await failRunMisconfigured(db, runId, () => NOW);
    }
    expect(await ask("u4", "d.com")).toEqual({ kind: "denied", reason: "ip_limit" });
  });

  it("the partial unique index allows a released + an active claim for one domain, never two active", async () => {
    const runId = await startedRun();
    await failRunMisconfigured(db, runId, () => NOW);
    await db.insert(freeAuditClaims).values({ userId: "u1", domain: "example.com", ip: "1", runId });
    await expect(db.insert(freeAuditClaims).values({ userId: "u2", domain: "example.com", ip: "1", runId })).rejects.toThrow();
  });
});
