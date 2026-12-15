import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, freeAuditClaims, platformSpendDaily, runs, sites } from "@/lib/db/schema";
import { ARTICLE_RUN_COPY, INTERVIEW_FAILED_COPY, VOICE_FAILED_COPY } from "@/lib/articles/copy";
import { ARTICLE_FAILED_COPY } from "@/lib/articles/types";
import { requestFreeAudit, FREE_TOKEN_BUDGET } from "@/lib/free-audit/gate";
import { REAPED_NON_FREE_MESSAGE, REAPED_RUN_MESSAGE, reapStuckRuns, type TriggerRunInfo } from "@/lib/free-audit/reaper";
import { PROPOSAL_FAILED_MESSAGE } from "@/lib/queue/copy";
import { TOPICS_FAILED_COPY } from "@/lib/topics/enqueue";

const NOW = new Date("2026-12-12T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
let db: Db;
let n = 0;

async function startedRun(over: Partial<typeof runs.$inferInsert> = {}) {
  n++;
  const d = await requestFreeAudit({
    db, user: { id: `u${n}`, emailVerified: true }, rawUrl: `site${n}.com`, ip: `5.5.5.${n}`,
    now: NOW, dailyTokenCap: 1e9, enqueue: async () => {},
  });
  const runId = (d as { runId: string }).runId;
  await db.update(runs).set({ triggerRunId: "run_t", enqueuedAt: minsAgo(15), ...over }).where(eq(runs.id, runId));
  return runId;
}
const get = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;

let info: TriggerRunInfo | null | Error;
const enqueue = vi.fn<(id: string) => Promise<void>>(async () => {});
const notify = vi.fn<(id: string) => Promise<void>>(async () => {});
const reap = () =>
  reapStuckRuns({
    db, now: NOW, enqueue, notify,
    retrieveTriggerRun: async () => {
      if (info instanceof Error) throw info;
      return info;
    },
  });

beforeEach(async () => {
  db = await createTestDb();
  info = { status: "PENDING_VERSION", createdAt: minsAgo(15) };
  enqueue.mockClear();
  notify.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("reapStuckRuns candidates", () => {
  it("skips runs enqueued less than 10 minutes ago", async () => {
    const id = await startedRun({ enqueuedAt: minsAgo(5) });
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect((await get(id)).requeueCount).toBe(0);
  });

  it("skips claimed, running, unreserved and non-queued runs", async () => {
    await startedRun({ claimedBy: "run_x" });
    await startedRun({ status: "running" });
    await startedRun({ spendReserved: false });
    await startedRun({ status: "succeeded" });
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("treats a legacy reserved run (enqueued_at NULL, trigger_run_id set) as a candidate", async () => {
    const id = await startedRun({ enqueuedAt: null });
    expect((await reap()).requeued).toEqual([id]);
  });

  it("never touches a hand-off in flight (enqueued_at NULL and trigger_run_id NULL)", async () => {
    const id = await startedRun({ enqueuedAt: null, triggerRunId: null });
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect((await get(id)).requeueCount).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("reapStuckRuns trigger run state", () => {
  it.each(["EXECUTING", "WAITING"])("never treats a %s trigger run as stuck, however old", async (status) => {
    const id = await startedRun({ enqueuedAt: minsAgo(60 * 10) });
    info = { status, createdAt: minsAgo(60 * 10) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect((await get(id)).requeueCount).toBe(0);
  });

  it.each(["QUEUED", "DEQUEUED", "DELAYED"])("%s is just backlog under 2 hours since enqueue", async (status) => {
    const id = await startedRun({ enqueuedAt: minsAgo(119) });
    info = { status, createdAt: minsAgo(119) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect((await get(id)).requeueCount).toBe(0);
  });

  it.each(["QUEUED", "DEQUEUED", "DELAYED"])("%s is stuck after 2 hours since enqueue", async (status) => {
    const id = await startedRun({ enqueuedAt: minsAgo(121) });
    info = { status, createdAt: minsAgo(121) };
    expect((await reap()).requeued).toEqual([id]);
  });

  it.each(["PENDING_VERSION", "EXPIRED", "CANCELED", "FAILED", "CRASHED", "SYSTEM_FAILURE", "TIMED_OUT"])(
    "%s is stuck",
    async (status) => {
      const id = await startedRun();
      info = { status, createdAt: minsAgo(15) };
      expect((await reap()).requeued).toEqual([id]);
    },
  );

  it("a 404 (null) is stuck", async () => {
    const id = await startedRun();
    info = null;
    expect((await reap()).requeued).toEqual([id]);
  });

  it("any other retrieve error skips the run this pass: nothing changes, warning names the HUI run id", async () => {
    const id = await startedRun({ requeueCount: 1 });
    info = new Error("503 from trigger");
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    const run = await get(id);
    expect(run.status).toBe("queued");
    expect(run.requeueCount).toBe(1);
    expect(run.spendReserved).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain(id);
  });

  it("no trigger_run_id (with an old enqueued_at) is stuck", async () => {
    const id = await startedRun({ triggerRunId: null });
    expect((await reap()).requeued).toEqual([id]);
  });
});

describe("reapStuckRuns actions", () => {
  it("first time: increments requeue_count and re-triggers; logs the run id only", async () => {
    const id = await startedRun();
    expect(await reap()).toEqual({ requeued: [id], failed: [] });
    expect(enqueue).toHaveBeenCalledWith(id);
    expect((await get(id)).requeueCount).toBe(1);
    expect((await get(id)).status).toBe("queued");
    expect(notify).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain(id);
  });

  it("second time: fails cleanly, releases claim and spend, notifies once", async () => {
    const id = await startedRun({ requeueCount: 1 });
    const [before] = await db.select().from(platformSpendDaily);
    expect(before!.tokens).toBe(FREE_TOKEN_BUDGET);
    expect(await reap()).toEqual({ requeued: [], failed: [id] });
    const run = await get(id);
    expect(run.status).toBe("failed");
    expect(run.error).toBe(REAPED_RUN_MESSAGE);
    expect(run.internalError).toContain("PENDING_VERSION");
    expect(run.spendReserved).toBe(false);
    expect(run.finishedAt).not.toBeNull();
    const [claim] = await db.select().from(freeAuditClaims).where(eq(freeAuditClaims.runId, id));
    expect(claim!.releasedAt).not.toBeNull();
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend!.tokens).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith(id);
    // a further pass finds nothing
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("also fails a stuck beta run and gives its reserved spend back", async () => {
    const [site] = await db.insert(sites).values({ accountId: "b1", url: "https://beta.com", domain: "beta.com" }).returning();
    const [run] = await db
      .insert(runs)
      .values({ siteId: site!.id, type: "audit", mode: "beta", tokenBudget: 1000, spendReserved: true, spendDay: "2026-12-12", triggerRunId: "run_t", enqueuedAt: minsAgo(15), requeueCount: 1 })
      .returning();
    await db.insert(platformSpendDaily).values({ day: "2026-12-12", tokens: 1000 });
    expect(await reap()).toEqual({ requeued: [], failed: [run!.id] });
    expect((await get(run!.id)).status).toBe("failed");
    expect((await get(run!.id)).error).toBe(REAPED_NON_FREE_MESSAGE);
    expect(REAPED_NON_FREE_MESSAGE).not.toContain("free audit");
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend!.tokens).toBe(0);
  });

  it("the gate records the reservation day", async () => {
    const id = await startedRun();
    expect((await get(id)).spendDay).toBe("2026-12-12");
  });

  it.each([["another day", "2026-12-11"], ["legacy NULL", null]] as const)(
    "does not touch the spend totals when spend_day is %s, but still frees the run",
    async (_n, day) => {
      const id = await startedRun({ requeueCount: 1, spendDay: day });
      expect(await reap()).toEqual({ requeued: [], failed: [id] });
      const run = await get(id);
      expect(run.spendReserved).toBe(false);
      expect(run.status).toBe("failed");
      const [spend] = await db.select().from(platformSpendDaily);
      expect(spend!.tokens).toBe(FREE_TOKEN_BUDGET);
      expect(notify).toHaveBeenCalledWith(id);
    },
  );

  it("spend release never goes below zero", async () => {
    const id = await startedRun({ requeueCount: 1 });
    await db.update(platformSpendDaily).set({ tokens: 10 });
    await reap();
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend!.tokens).toBe(0);
    expect((await get(id)).status).toBe("failed");
  });

  it("a failed re-trigger still leaves the run to be failed on the next pass", async () => {
    const id = await startedRun();
    enqueue.mockRejectedValueOnce(new Error("down"));
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    expect((await get(id)).requeueCount).toBe(1);
    expect((await reap()).failed).toEqual([id]);
  });
});

describe("reapStuckRuns concurrency guard", () => {
  it("never touches a run a worker claims between the scan and the update", async () => {
    const id = await startedRun({ requeueCount: 1 });
    // The worker claims the run while the reaper is retrieving the Trigger run state.
    const claiming = reapStuckRuns({
      db, now: NOW, enqueue, notify,
      retrieveTriggerRun: async () => {
        await db.update(runs).set({ claimedBy: "run_worker", status: "running" }).where(eq(runs.id, id));
        return { status: "PENDING_VERSION", createdAt: minsAgo(15) };
      },
    });
    expect(await claiming).toEqual({ requeued: [], failed: [] });
    const run = await get(id);
    expect(run.status).toBe("running");
    expect(run.error).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend!.tokens).toBe(FREE_TOKEN_BUDGET);
  });

  it("does not re-trigger a run whose reservation was released concurrently", async () => {
    const id = await startedRun();
    const r = await reapStuckRuns({
      db, now: NOW, enqueue, notify,
      retrieveTriggerRun: async () => {
        await db.update(runs).set({ spendReserved: false }).where(eq(runs.id, id));
        return null;
      },
    });
    expect(r.requeued).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect((await get(id)).requeueCount).toBe(0);
  });

  it("does not re-trigger a run claimed concurrently", async () => {
    const id = await startedRun();
    const r = await reapStuckRuns({
      db, now: NOW, enqueue, notify,
      retrieveTriggerRun: async () => {
        await db.update(runs).set({ claimedBy: "run_worker", status: "running" }).where(eq(runs.id, id));
        return null;
      },
    });
    expect(r.requeued).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect((await get(id)).requeueCount).toBe(0);
  });
});

describe("reapStuckRuns: runs on the owner's key (paid)", () => {
  async function paidRun(over: Partial<typeof runs.$inferInsert> = {}) {
    n++;
    const [site] = await db.insert(sites).values({ accountId: "owner", url: `https://paid${n}.com`, domain: `paid${n}.com` }).returning();
    const [run] = await db
      .insert(runs)
      .values({ siteId: site.id, type: "audit", mode: "paid", status: "queued", tokenBudget: 40_000, triggerRunId: "run_t", enqueuedAt: minsAgo(15), ...over })
      .returning();
    return run.id;
  }

  it("a stuck paid audit is re-triggered once, then failed with fixed copy; no claim or spend is touched", async () => {
    await db.insert(platformSpendDaily).values({ day: "2026-12-12", tokens: 777 });
    const id = await paidRun();
    expect(await reap()).toEqual({ requeued: [id], failed: [] });
    expect(enqueue).toHaveBeenCalledWith(id);
    expect(await reap()).toEqual({ requeued: [], failed: [id] });
    const run = await get(id);
    expect(run).toMatchObject({ status: "failed", error: REAPED_NON_FREE_MESSAGE, spendReserved: false });
    expect(run.internalError).toContain("PENDING_VERSION");
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend!.tokens).toBe(777);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("leaves a healthy, recent or claimed paid audit, and paid daily runs, alone", async () => {
    await paidRun({ enqueuedAt: minsAgo(5) });
    await paidRun({ claimedBy: "run_x" });
    await paidRun({ type: "daily", localDate: "2026-12-12" });
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    info = { status: "EXECUTING", createdAt: minsAgo(60) };
    await paidRun({ enqueuedAt: minsAgo(60) });
    expect(await reap()).toEqual({ requeued: [], failed: [] });
  });

  it("a proposal run left running after its Trigger run ended is failed (no re-trigger); an executing one is left", async () => {
    const stuck = await paidRun({ type: "proposal", status: "running", claimedBy: "run_t", startedAt: minsAgo(30), enqueuedAt: minsAgo(30) });
    info = { status: "EXECUTING", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    info = { status: "CRASHED", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [stuck] });
    expect(await get(stuck)).toMatchObject({ status: "failed", error: PROPOSAL_FAILED_MESSAGE });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a recent proposal run is never touched, and a gone Trigger run (404) counts as stuck", async () => {
    const recent = await paidRun({ type: "proposal", status: "running", startedAt: minsAgo(5), enqueuedAt: minsAgo(5) });
    info = null;
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    await db.update(runs).set({ startedAt: minsAgo(20), enqueuedAt: minsAgo(20) }).where(eq(runs.id, recent));
    expect((await reap()).failed).toEqual([recent]);
  });

  it("a topics run left running after its Trigger run ended is failed with the topics copy; an executing one is left", async () => {
    const stuck = await paidRun({ type: "topics", status: "running", claimedBy: "run_t", startedAt: minsAgo(30), enqueuedAt: minsAgo(30) });
    info = { status: "EXECUTING", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    info = { status: "CRASHED", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [stuck] });
    const run = await get(stuck);
    expect(run).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });
    expect(run.internalError).toContain("reaper:");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a recent topics run is never touched; once old, a gone Trigger run (404) counts as stuck", async () => {
    const recent = await paidRun({ type: "topics", status: "running", startedAt: minsAgo(5), enqueuedAt: minsAgo(5) });
    info = null;
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    await db.update(runs).set({ startedAt: minsAgo(20), enqueuedAt: minsAgo(20) }).where(eq(runs.id, recent));
    expect((await reap()).failed).toEqual([recent]);
    expect(await get(recent)).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });
  });
  it("a queued topics row whose Trigger run was cancelled, is gone or never got recorded is failed once old; a fresh one is left", async () => {
    const fresh = await paidRun({ type: "topics", status: "queued", startedAt: null, enqueuedAt: minsAgo(5) });
    const cancelled = await paidRun({ type: "topics", status: "queued", startedAt: null, enqueuedAt: minsAgo(15) });
    info = { status: "CANCELED", createdAt: minsAgo(15) };
    expect(await reap()).toEqual({ requeued: [], failed: [cancelled] });
    expect(await get(cancelled)).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });
    expect((await get(fresh)).status).toBe("queued");

    await db.update(runs).set({ enqueuedAt: minsAgo(15) }).where(eq(runs.id, fresh));
    info = null;
    expect((await reap()).failed).toEqual([fresh]);
    expect(await get(fresh)).toMatchObject({ status: "failed", error: TOPICS_FAILED_COPY.failed });

    const noHandle = await paidRun({ type: "topics", status: "queued", startedAt: null, enqueuedAt: minsAgo(15), triggerRunId: null });
    expect((await reap()).failed).toEqual([noHandle]);
    expect((await get(noHandle)).internalError).toContain("no trigger run recorded");
  });

  it("a queued topics row waiting for capacity is left until the 2-hour backlog limit", async () => {
    const waiting = await paidRun({ type: "topics", status: "queued", startedAt: null, enqueuedAt: minsAgo(30) });
    info = { status: "QUEUED", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    await db.update(runs).set({ enqueuedAt: minsAgo(121) }).where(eq(runs.id, waiting));
    expect((await reap()).failed).toEqual([waiting]);
  });

  async function withArticle(status: "queued" | "writing") {
    const runId = await paidRun({ type: "article", status: "running", claimedBy: "run_t", startedAt: minsAgo(30), enqueuedAt: minsAgo(30) });
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    const [t] = await db
      .insert(articleTopics)
      .values({ siteId: run.siteId, title: "T", targetQuery: `q${runId}`, queryKey: `q${runId}`, intent: "informational", source: "manual", status: "accepted" })
      .returning();
    const [a] = await db.insert(articles).values({ siteId: run.siteId, topicId: t.id, status, runId, countsTowardCapAt: NOW }).returning();
    await db.update(runs).set({ articleId: a.id }).where(eq(runs.id, runId));
    return { runId, articleId: a.id };
  }

  it("a stuck article run is failed with the article copy and its article is failed and uncounted", async () => {
    const { runId, articleId } = await withArticle("writing");
    info = { status: "EXECUTING", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [] });
    info = { status: "CRASHED", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [runId] });
    expect(await get(runId)).toMatchObject({ status: "failed", error: ARTICLE_RUN_COPY.failed });
    const [a] = await db.select().from(articles).where(eq(articles.id, articleId));
    expect(a).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY, countsTowardCapAt: null });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a stale run never fails its article once a newer write queued it again", async () => {
    const { runId, articleId } = await withArticle("queued");
    info = { status: "CRASHED", createdAt: minsAgo(30) };
    expect(await reap()).toEqual({ requeued: [], failed: [runId] });
    expect((await db.select().from(articles).where(eq(articles.id, articleId)))[0].status).toBe("queued");
  });

  describe("articles stuck queued with no run under way", () => {
    async function queuedArticle(updatedAt: Date, over: Partial<typeof articles.$inferInsert> = {}) {
      n++;
      const [site] = await db.insert(sites).values({ accountId: "owner", url: `https://q${n}.com`, domain: `q${n}.com` }).returning();
      const [t] = await db
        .insert(articleTopics)
        .values({ siteId: site.id, title: "T", targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status: "accepted" })
        .returning();
      const [a] = await db.insert(articles).values({ siteId: site.id, topicId: t.id, status: "queued", updatedAt, ...over }).returning();
      return a;
    }
    const article = async (id: string) => (await db.select().from(articles).where(eq(articles.id, id)))[0];

    it("fails one queued over 2 hours with no queued or running article run, with the article copy", async () => {
      const stuck = await queuedArticle(minsAgo(121));
      // An ended run of it doesn't count as under way.
      await db.insert(runs).values({ siteId: stuck.siteId, articleId: stuck.id, type: "article", mode: "paid", status: "failed", tokenBudget: 1 });
      const recent = await queuedArticle(minsAgo(119));
      await reap();
      expect(await article(stuck.id)).toMatchObject({ status: "failed", error: ARTICLE_FAILED_COPY });
      expect((await article(recent.id)).status).toBe("queued");
    });

    it("leaves one whose article run is queued or running", async () => {
      for (const status of ["queued", "running"] as const) {
        const a = await queuedArticle(minsAgo(500));
        await db.insert(runs).values({ siteId: a.siteId, articleId: a.id, type: "article", mode: "paid", status, tokenBudget: 1, triggerRunId: "run_t", enqueuedAt: minsAgo(1), startedAt: minsAgo(1) });
        await reap();
        expect((await article(a.id)).status).toBe("queued");
      }
    });

    it("a stuck Rewrite goes back to ready with the copy, keeping the written article", async () => {
      const a = await queuedArticle(minsAgo(180), { html: "<p>x</p>", countsTowardCapAt: minsAgo(500) });
      await reap();
      expect(await article(a.id)).toMatchObject({ status: "ready", html: "<p>x</p>", error: ARTICLE_FAILED_COPY });
    });
  });

  it("a stuck voice run is failed with the voice copy", async () => {
    const id = await paidRun({ type: "voice", status: "running", startedAt: minsAgo(30), enqueuedAt: minsAgo(30) });
    info = null;
    expect((await reap()).failed).toEqual([id]);
    expect(await get(id)).toMatchObject({ status: "failed", error: VOICE_FAILED_COPY.failed });
  });

  it("an interview turn left running (stream died) is failed and charged its estimate; a recent one is left", async () => {
    const recent = await paidRun({ type: "interview", status: "running", tokenBudget: 900, triggerRunId: null, enqueuedAt: null, startedAt: minsAgo(2) });
    const old = await paidRun({ type: "interview", status: "running", tokenBudget: 900, triggerRunId: null, enqueuedAt: null, startedAt: minsAgo(20) });
    const retrieve = vi.fn();
    const res = await reapStuckRuns({ db, now: NOW, enqueue, notify, retrieveTriggerRun: retrieve });
    expect(res).toEqual({ requeued: [], failed: [old] });
    expect(retrieve).not.toHaveBeenCalled();
    expect(await get(old)).toMatchObject({ status: "failed", error: INTERVIEW_FAILED_COPY, tokensUsed: 900 });
    expect((await get(recent)).status).toBe("running");
  });
});
