import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, platformSpendDaily, runs, sites } from "@/lib/db/schema";
import { addBetaSite, BETA_MAX_SITES, BETA_TOKEN_BUDGET } from "@/lib/dashboard/add-site";
import { releaseQueuedFreeAudits } from "@/lib/free-audit/release";
import { createTestDb } from "../../helpers/db";

const NOW = new Date("2026-12-12T10:00:00Z");
const CAP = 10_000_000;
const user = { id: "u1", email: "beta@example.com", emailVerified: true };
let db: Db;
let enqueue: ReturnType<typeof vi.fn<(runId: string) => Promise<void>>>;

const add = (over: Partial<Parameters<typeof addBetaSite>[0]> = {}) =>
  addBetaSite({ db, user, rawUrl: "https://example.com", now: NOW, dailyTokenCap: CAP, enqueue, ...over });

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  db = await createTestDb();
  enqueue = vi.fn(async () => {});
});

describe("addBetaSite", () => {
  it("starts: site + beta run, budget reserved, enqueued, no claim row", async () => {
    const d = await add();
    expect(d.kind).toBe("started");
    if (d.kind !== "started") return;
    expect(enqueue).toHaveBeenCalledWith(d.runId);
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run).toMatchObject({ siteId: d.siteId, type: "audit", mode: "beta", status: "queued", tokenBudget: BETA_TOKEN_BUDGET, spendReserved: true, spendDay: "2026-12-12" });
    const [site] = await db.select().from(sites).where(eq(sites.id, d.siteId));
    expect(site).toMatchObject({ accountId: "u1", domain: "example.com" });
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(BETA_TOKEN_BUDGET);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("queues when the platform cap is hit, and the hourly release then starts the beta run", async () => {
    const d = await add({ dailyTokenCap: 0 });
    expect(d.kind).toBe("queued");
    if (d.kind !== "queued") return;
    expect(enqueue).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run.spendReserved).toBe(false);
    const started = await releaseQueuedFreeAudits({ db, now: NOW, dailyTokenCap: BETA_TOKEN_BUDGET, enqueue });
    expect(started).toEqual([d.runId]);
    const [after] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(after.spendReserved).toBe(true);
  });

  it("a failed enqueue gives the budget back and leaves the run queued", async () => {
    enqueue.mockRejectedValue(new Error("down"));
    const d = await add();
    expect(d.kind).toBe("queued");
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(0);
    const [run] = await db.select().from(runs);
    expect(run).toMatchObject({ spendReserved: false, spendDay: null, status: "queued" });
  });

  it("refuses the 11th site with no rows created", async () => {
    for (let i = 0; i < BETA_MAX_SITES; i++) expect((await add({ rawUrl: `site${i}.com` })).kind).toBe("started");
    enqueue.mockClear();
    expect(await add({ rawUrl: "one-too-many.com" })).toEqual({ kind: "denied", reason: "site_limit" });
    expect(await db.select().from(sites)).toHaveLength(BETA_MAX_SITES);
    expect(await db.select().from(runs)).toHaveLength(BETA_MAX_SITES);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("the site cap counts only this account", async () => {
    for (let i = 0; i < BETA_MAX_SITES; i++) await add({ rawUrl: `site${i}.com` });
    expect((await add({ user: { ...user, id: "u2" }, rawUrl: "site0.com" })).kind).toBe("started");
  });

  it("same domain (any variant) is already_added with the existing site id, no new run", async () => {
    const first = await add();
    if (first.kind !== "started") throw new Error("expected started");
    const again = await add({ rawUrl: "http://www.EXAMPLE.com/about" });
    expect(again).toEqual({ kind: "denied", reason: "already_added", siteId: first.siteId });
    expect(await db.select().from(runs)).toHaveLength(1);
  });

  it("non-beta, unverified and invalid urls are denied without rows", async () => {
    expect(await add({ user: { ...user, email: "other@example.com" } })).toEqual({ kind: "denied", reason: "not_beta" });
    expect(await add({ user: { ...user, emailVerified: false } })).toEqual({ kind: "denied", reason: "email_unverified" });
    expect(await add({ rawUrl: "http://localhost" })).toEqual({ kind: "denied", reason: "invalid_url" });
    expect(await db.select().from(sites)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
