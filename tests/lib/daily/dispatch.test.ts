import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDueDailyRuns, dispatchDailyRuns, unenqueuedDailyRuns, localDateAndHour, type DueDailyRun } from "@/lib/daily/dispatch";
import { isFullCrawlDay } from "@/lib/daily/pipeline";
import type { Db } from "@/lib/db/client";
import { runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const savedBeta = process.env.HUI_BETA_EMAILS;
let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  process.env.HUI_BETA_EMAILS = "owner@example.com";
  await db.insert(user).values([
    { id: "acct", name: "Owner", email: "owner@example.com", emailVerified: true },
    { id: "plain", name: "Plain", email: "plain@example.com" },
  ]);
});
afterEach(() => {
  if (savedBeta === undefined) delete process.env.HUI_BETA_EMAILS;
  else process.env.HUI_BETA_EMAILS = savedBeta;
});

async function addSite(over: Partial<typeof sites.$inferInsert> = {}) {
  const [s] = await db
    .insert(sites)
    .values({ accountId: "acct", url: "https://example.com", domain: "example.com", dailyEnabled: true, timezone: "America/New_York", dailyHour: 5, ...over })
    .returning();
  return s;
}
const at = (iso: string) => new Date(iso);
const allRuns = () => db.select().from(runs);

describe("localDateAndHour", () => {
  it("converts to the site's timezone", () => {
    expect(localDateAndHour("America/New_York", at("2026-12-13T03:30:00Z"))).toEqual({ localDate: "2026-12-12", hour: 22 });
  });
  it("invalid timezone falls back to UTC", () => {
    expect(localDateAndHour("Not/AZone", at("2026-12-13T03:30:00Z"))).toEqual({ localDate: "2026-12-13", hour: 3 });
  });
  it("midnight is hour 0, not 24", () => {
    expect(localDateAndHour("UTC", at("2026-12-13T00:05:00Z")).hour).toBe(0);
  });
});

describe("createDueDailyRuns", () => {
  it("site at dailyHour 5 in America/New_York is due at 10:07Z in winter, not at 09:07Z", async () => {
    const s = await addSite();
    expect(await createDueDailyRuns(db, at("2026-12-13T09:07:00Z"))).toEqual([]);
    const made = await createDueDailyRuns(db, at("2026-12-13T10:07:00Z"));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ siteId: s.id, localDate: "2026-12-13" });
    const [row] = await allRuns();
    expect(row).toMatchObject({ type: "daily", mode: "paid", tokenBudget: 0, status: "queued", spendReserved: false, localDate: "2026-12-13" });
    expect(row.full).toBe(isFullCrawlDay(s.id, "2026-12-13"));
  });

  it("exactly one run per local date even when dispatched twice in the same hour", async () => {
    await addSite();
    const first = await createDueDailyRuns(db, at("2026-12-13T10:07:00Z"));
    const second = await createDueDailyRuns(db, at("2026-12-13T10:07:30Z"));
    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(await allRuns()).toHaveLength(1);
  });

  it("skipped ticks catch up later the same local date; next local date creates a new run", async () => {
    await addSite();
    expect(await createDueDailyRuns(db, at("2026-12-13T17:07:00Z"))).toHaveLength(1); // first tick seen is 12:07 local
    expect(await createDueDailyRuns(db, at("2026-12-13T18:07:00Z"))).toEqual([]);
    const next = await createDueDailyRuns(db, at("2026-12-14T10:07:00Z"));
    expect(next).toHaveLength(1);
    expect(next[0].localDate).toBe("2026-12-14");
    expect(await allRuns()).toHaveLength(2);
  });

  it("DST spring-forward date: still one run", async () => {
    await addSite();
    // 2027-03-14: clocks jump 02:00 EST -> 03:00 EDT at 07:00Z. 08:07Z is 04:07 local, 09:07Z is 05:07 local.
    expect(await createDueDailyRuns(db, at("2027-03-14T08:07:00Z"))).toEqual([]);
    expect(await createDueDailyRuns(db, at("2027-03-14T09:07:00Z"))).toHaveLength(1);
    expect(await createDueDailyRuns(db, at("2027-03-14T10:07:00Z"))).toEqual([]);
    expect(await createDueDailyRuns(db, at("2027-03-14T23:07:00Z"))).toEqual([]);
    expect(await allRuns()).toHaveLength(1);
  });

  it("site with dailyEnabled false or not entitled is never due", async () => {
    await addSite({ dailyEnabled: false });
    expect(await createDueDailyRuns(db, at("2026-12-13T15:07:00Z"))).toEqual([]);
    expect(await allRuns()).toHaveLength(0);
  });

  it("daily_enabled site owned by a non-beta account gets no run (cost guard)", async () => {
    await addSite({ accountId: "plain" });
    expect(await createDueDailyRuns(db, at("2026-12-13T15:07:00Z"))).toEqual([]);
    expect(await allRuns()).toHaveLength(0);
  });

  it("invalid timezone falls back to UTC", async () => {
    await addSite({ timezone: "Not/AZone", dailyHour: 5 });
    expect(await createDueDailyRuns(db, at("2026-12-13T04:07:00Z"))).toEqual([]);
    const made = await createDueDailyRuns(db, at("2026-12-13T05:07:00Z"));
    expect(made).toHaveLength(1);
    expect(made[0].localDate).toBe("2026-12-13");
  });
});

describe("dispatchDailyRuns", () => {
  const ok = () => Promise.resolve();

  it("hands new runs to Trigger and stamps enqueuedAt only", async () => {
    await addSite();
    const trigger = vi.fn(ok);
    const res = await dispatchDailyRuns({ db, now: at("2026-12-13T10:07:00Z"), trigger });
    expect(res).toEqual({ created: 1, enqueued: 1, failedChunks: 0 });
    const [row] = await allRuns();
    expect(row.triggerRunId).toBeNull(); // the daily-run task stamps its own id
    expect(row.enqueuedAt).not.toBeNull();
    // Next tick: nothing created, nothing pending.
    const again = await dispatchDailyRuns({ db, now: at("2026-12-13T11:07:00Z"), trigger });
    expect(again).toEqual({ created: 0, enqueued: 0, failedChunks: 0 });
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it("a run left queued without a handle by a failed tick is picked up by the next tick", async () => {
    await addSite();
    const failing = vi.fn().mockRejectedValue(new TypeError("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await dispatchDailyRuns({ db, now: at("2026-12-13T10:07:00Z"), trigger: failing });
    expect(first).toEqual({ created: 1, enqueued: 0, failedChunks: 1 });
    expect((await allRuns())[0].enqueuedAt).toBeNull();

    const trigger = vi.fn(ok);
    const second = await dispatchDailyRuns({ db, now: at("2026-12-13T11:07:00Z"), trigger });
    expect(second).toEqual({ created: 0, enqueued: 1, failedChunks: 0 });
    expect((await allRuns())[0].enqueuedAt).not.toBeNull();
  });

  it("does not re-pick a run two local dates old", async () => {
    await addSite();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await dispatchDailyRuns({ db, now: at("2026-12-13T10:07:00Z"), trigger: vi.fn().mockRejectedValue(new Error("x")) });
    const trigger = vi.fn(ok);
    // Two local dates later, before the daily hour: the run is stale and not handed over.
    const res = await dispatchDailyRuns({ db, now: at("2026-12-15T08:07:00Z"), trigger });
    expect(res.enqueued).toBe(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("a failing chunk does not stop later chunks, and chunks hold at most 100 runs", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com`, dailyEnabled: true, timezone: "UTC", dailyHour: 0 }));
    await db.insert(sites).values(many);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sizes: number[] = [];
    const trigger = vi.fn(async (chunk: DueDailyRun[]) => {
      sizes.push(chunk.length);
      if (sizes.length === 2) throw new Error("secret-token-xyz");
      return;
    });
    const res = await dispatchDailyRuns({ db, now: at("2026-12-13T10:07:00Z"), trigger });
    expect(sizes).toEqual([100, 100, 50]);
    expect(res).toEqual({ created: 250, enqueued: 150, failedChunks: 1 });
    const stamped = (await allRuns()).filter((r) => r.enqueuedAt !== null);
    expect(stamped).toHaveLength(150);
    // Only the error name is logged, never the message.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret-token-xyz");
  });

  it("never touches audit runs or already-enqueued daily runs", async () => {
    const s = await addSite();
    await db.insert(runs).values({ siteId: s.id, type: "audit", mode: "free", tokenBudget: 1000 });
    const trigger = vi.fn(ok);
    await dispatchDailyRuns({ db, now: at("2026-12-13T09:07:00Z"), trigger });
    expect(trigger).not.toHaveBeenCalled();
    const [audit] = await db.select().from(runs).where(eq(runs.type, "audit"));
    expect(audit.enqueuedAt).toBeNull();
  });
});

describe("dispatchDailyRuns: nightly Agency extra-site sweep", () => {
  it("runs once a day, in the 04:00 UTC tick, after the hand-off", async () => {
    await addSite({ timezone: "UTC", dailyHour: 4 });
    const order: string[] = [];
    const trigger = vi.fn(async () => { order.push("trigger"); });
    const sweepExtraSites = vi.fn(async () => { order.push("sweep"); });
    for (let h = 0; h < 24; h++) {
      await dispatchDailyRuns({ db, now: at(`2026-12-13T${String(h).padStart(2, "0")}:07:00Z`), trigger, sweepExtraSites });
    }
    expect(sweepExtraSites).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["trigger", "sweep"]);
  });

  it("a failing sweep never breaks dispatch and logs only the error name", async () => {
    await addSite({ timezone: "UTC", dailyHour: 0 });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const sweepExtraSites = vi.fn().mockRejectedValue(Object.assign(new Error("rk_live_secret"), { name: "StripeAuthenticationError" }));
    const res = await dispatchDailyRuns({ db, now: at("2026-12-13T04:07:00Z"), trigger: vi.fn(async () => {}), sweepExtraSites });
    expect(res).toEqual({ created: 1, enqueued: 1, failedChunks: 0 });
    expect(err).toHaveBeenCalledWith(expect.any(String), "StripeAuthenticationError");
    expect(JSON.stringify(err.mock.calls)).not.toContain("rk_live_secret");
  });
});

describe("unenqueuedDailyRuns", () => {
  it("picks up an unenqueued queued run of the previous local date but not older ones", async () => {
    const s = await addSite({ dailyEnabled: false });
    await db.insert(runs).values([
      { siteId: s.id, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-09" },
      { siteId: s.id, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-08" },
    ]);
    const found = await unenqueuedDailyRuns(db, at("2027-01-10T15:00:00Z"));
    expect(found.map((r) => r.localDate)).toEqual(["2027-01-09"]);
  });
});
