import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { DAILY_RUN_PAUSED_MESSAGE } from "@/lib/daily/run-display";
import { buildLoopView, createRunNow, nextDailyRunAt } from "@/lib/dashboard/loop";
import { createTestDb } from "../../helpers/db";

describe("nextDailyRunAt", () => {
  it("is the first :07 tick at or after the daily hour, local", () => {
    // 2027-01-10 08:00Z = 03:00 Jan 10 New York (EST). Daily hour 5 -> 05:07 EST Jan 10 = 10:07Z.
    expect(nextDailyRunAt("America/New_York", 5, new Date("2027-01-10T08:00:00Z"), false).toISOString()).toBe("2027-01-10T10:07:00.000Z");
  });
  it("is tomorrow once today's run exists", () => {
    // Jan 10 06:00 EST (11:00Z), today's run exists -> Jan 11 05:07 EST = 10:07Z.
    expect(nextDailyRunAt("America/New_York", 5, new Date("2027-01-10T11:00:00Z"), true).toISOString()).toBe("2027-01-11T10:07:00.000Z");
  });
  it("catches up on the next tick when the hour has passed without a run", () => {
    expect(nextDailyRunAt("America/New_York", 5, new Date("2027-01-10T11:30:00Z"), false).toISOString()).toBe("2027-01-10T12:07:00.000Z");
  });
  it("follows the local clock across the US spring-forward (2027-03-14)", () => {
    // Mar 13 05:30 EST (10:30Z) run exists; next is Mar 14 05:07 EDT = 09:07Z, not 10:07Z.
    expect(nextDailyRunAt("America/New_York", 5, new Date("2027-03-13T10:30:00Z"), true).toISOString()).toBe("2027-03-14T09:07:00.000Z");
  });
  it("handles an hour that does not exist on the DST day (02:xx) by the first real tick after it", () => {
    // Daily hour 2 on Mar 14: local 01:07 EST -> next tick is 03:07 EDT (07:07Z), hour 3 >= 2.
    expect(nextDailyRunAt("America/New_York", 2, new Date("2027-03-13T10:30:00Z"), true).toISOString()).toBe("2027-03-14T07:07:00.000Z");
  });
});

let db: Db;
let siteId: string;
beforeEach(async () => {
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com", timezone: "UTC", dailyHour: 5, dailyEnabled: true }).returning();
  siteId = s.id;
});

const usage = { fetches: 1, notModified: 0, bytes: 1, gscCalls: 0, psiCalls: 0, emails: 2, durationMs: 4200 };

describe("buildLoopView", () => {
  it("lists daily runs newest first with usage mapped, and null usage as null", async () => {
    await db.insert(runs).values([
      { siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-08", status: "succeeded", full: true, usage, finishedAt: new Date("2027-01-08T05:09:00Z") },
      { siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-09", status: "failed", usage: null },
    ]);
    const view = await buildLoopView(db, siteId, new Date("2027-01-10T01:00:00Z"));
    expect(view.history.map((h) => h.localDate)).toEqual(["2027-01-09", "2027-01-08"]);
    expect(view.history[0]).toMatchObject({ status: "failed", full: null, durationMs: null, emails: null, finishedAt: null });
    expect(view.history[1]).toMatchObject({ status: "succeeded", full: true, durationMs: 4200, emails: 2, finishedAt: "2027-01-08T05:09:00.000Z" });
    expect(view.todayRun).toBeNull();
    expect(view.nextRunAt).toBe("2027-01-10T05:07:00.000Z");
  });
  it("reports today's run and a null next run when disabled", async () => {
    await db.update(sites).set({ dailyEnabled: false });
    const r = await createRunNow(db, siteId, new Date("2027-01-10T08:00:00Z"));
    const view = await buildLoopView(db, siteId, new Date("2027-01-10T08:30:00Z"));
    expect(view.enabled).toBe(false);
    expect(view.nextRunAt).toBeNull();
    expect(view.todayRun).toEqual({ status: "queued", runId: (r as { runId: string }).runId });
  });
  it("caps history at 30", async () => {
    const day = (i: number) => new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
    await db.insert(runs).values(Array.from({ length: 35 }, (_, i) => ({ siteId, type: "daily" as const, mode: "paid" as const, tokenBudget: 0, localDate: day(i) })));
    const { history } = await buildLoopView(db, siteId, new Date("2027-01-10T00:00:00Z"));
    expect(history).toHaveLength(30);
    expect(history[0].localDate).toBe(day(34));
  });
});

describe("createRunNow", () => {
  it("creates one run, then reports exists on the second press", async () => {
    const now = new Date("2027-01-10T08:00:00Z");
    const first = await createRunNow(db, siteId, now);
    expect(first).toMatchObject({ kind: "created", localDate: "2027-01-10" });
    expect(await createRunNow(db, siteId, now)).toEqual({ kind: "exists", status: "queued" });
    expect(await db.select().from(runs)).toHaveLength(1);
  });
  it("concurrent presses create exactly one run", async () => {
    const now = new Date("2027-01-10T08:00:00Z");
    const results = await Promise.all([createRunNow(db, siteId, now), createRunNow(db, siteId, now)]);
    expect(results.filter((r) => r.kind === "created")).toHaveLength(1);
    expect(await db.select().from(runs)).toHaveLength(1);
  });
  it("reports exists when the scheduled run already exists for the local date", async () => {
    await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-10", status: "succeeded" });
    expect(await createRunNow(db, siteId, new Date("2027-01-10T20:00:00Z"))).toEqual({ kind: "exists", status: "succeeded" });
    expect(await db.select().from(runs)).toHaveLength(1);
  });
  it("a paused site gets no run", async () => {
    await db.update(sites).set({ pausedAt: new Date() });
    expect(await createRunNow(db, siteId, new Date("2027-01-10T08:00:00Z"))).toEqual({ kind: "paused" });
    expect(await db.select().from(runs)).toHaveLength(0);
  });
  it("a run skipped while the site was paused is shown as skipped, and Run now after unpausing reuses it", async () => {
    const [skipped] = await db
      .insert(runs)
      .values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate: "2027-01-10", status: "succeeded", error: DAILY_RUN_PAUSED_MESSAGE, finishedAt: new Date("2027-01-10T07:00:00Z"), full: true })
      .returning();
    const view = await buildLoopView(db, siteId, new Date("2027-01-10T08:00:00Z"));
    expect(view.todayRun).toEqual({ status: "skipped", runId: skipped.id });
    expect(view.history[0]).toMatchObject({ status: "skipped", full: null });

    expect(await createRunNow(db, siteId, new Date("2027-01-10T08:00:00Z"))).toEqual({ kind: "created", runId: skipped.id, localDate: "2027-01-10", revived: true });
    const [row] = await db.select().from(runs);
    expect(row).toMatchObject({ status: "queued", error: null, finishedAt: null, enqueuedAt: null });
    // A second press sees the queued run.
    expect(await createRunNow(db, siteId, new Date("2027-01-10T08:00:00Z"))).toEqual({ kind: "exists", status: "queued" });
  });
  it("uses the site's local date", async () => {
    await db.update(sites).set({ timezone: "Asia/Hong_Kong" });
    expect(await createRunNow(db, siteId, new Date("2027-01-10T20:00:00Z"))).toMatchObject({ kind: "created", localDate: "2027-01-11" });
  });
});
