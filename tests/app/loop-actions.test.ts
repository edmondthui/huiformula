import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { runs, sites, subscriptions } from "@/lib/db/schema";
import { DAILY_RUN_PAUSED_MESSAGE } from "@/lib/daily/run-display";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null, triggerFails: false }));
const trigger = vi.hoisted(() => vi.fn());
const reset = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async (k: string) => `key(${k})`, reset },
  tasks: { trigger },
}));

import { runDailyNow, saveLoopSettings } from "@/app/(app)/sites/[siteId]/loop/actions";

let db: Db;
let siteId: string;
const site = async () => (await db.select().from(sites).where(eq(sites.id, siteId)))[0];
const good = { enabled: true, timezone: "America/New_York", dailyHour: 9 };

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  reset.mockReset().mockResolvedValue(undefined);
  trigger.mockResolvedValue({ id: "run_1" });
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com" }).returning();
  siteId = s.id;
});

describe("saveLoopSettings", () => {
  it("saves a valid schedule", async () => {
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop?loop=saved`);
    expect(await site()).toMatchObject({ dailyEnabled: true, timezone: "America/New_York", dailyHour: 9 });
  });
  it.each([
    ["bad timezone", { ...good, timezone: "Mars/Olympus" }],
    ["empty timezone", { ...good, timezone: "" }],
    ["hour 24", { ...good, dailyHour: 24 }],
    ["hour -1", { ...good, dailyHour: -1 }],
    ["fractional hour", { ...good, dailyHour: 5.5 }],
    ["string hour", { ...good, dailyHour: "5" as unknown as number }],
    ["non-boolean enabled", { ...good, enabled: "yes" as unknown as boolean }],
  ])("rejects %s and saves nothing", async (_n, bad) => {
    await expect(saveLoopSettings(siteId, bad)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop?loop=invalid`);
    expect(await site()).toMatchObject({ dailyEnabled: false, timezone: "UTC", dailyHour: 5 });
  });
  it("non-owner gets notFound, nothing changes", async () => {
    state.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow("NOT_FOUND");
    expect(await site()).toMatchObject({ dailyEnabled: false });
  });
  it("non-beta owner is sent back to the locked tab, nothing changes", async () => {
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop`);
    expect(await site()).toMatchObject({ dailyEnabled: false });
  });
  it("an owner with an active subscription (not beta) can save", async () => {
    state.user = { id: "acct", email: "paying@example.com", emailVerified: true };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop?loop=saved`);
    expect(await site()).toMatchObject({ dailyEnabled: true });
  });
  it("an owner whose subscription is canceled is sent back to the locked tab", async () => {
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "canceled", plan: "starter", interval: "month" });
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop`);
    expect(await site()).toMatchObject({ dailyEnabled: false });
  });
  it("a paused site (over the plan's site limit) is sent back with the paused notice, nothing changes", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow(new RegExp(`^REDIRECT:/sites/${siteId}/loop\\?loop=paused$`));
    expect(await site()).toMatchObject({ dailyEnabled: false, timezone: "UTC", dailyHour: 5 });
  });
  it("signed-out goes to sign-in", async () => {
    state.user = null;
    await expect(saveLoopSettings(siteId, good)).rejects.toThrow("REDIRECT:/sign-in");
  });
});

describe("runDailyNow", () => {
  it("creates one run, triggers it with the dispatcher's key and stamps enqueued_at (works with daily checks off)", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop?loop=started`);
    const rows = await db.select().from(runs);
    expect(rows).toHaveLength(1);
    expect(rows[0].enqueuedAt).not.toBeNull();
    expect(trigger).toHaveBeenCalledWith("daily-run", { runId: rows[0].id }, { idempotencyKey: `key(daily:${siteId}:${rows[0].localDate})` });
  });
  it("a second press creates no run and does not trigger again", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=running");
    expect(await db.select().from(runs)).toHaveLength(1);
    expect(trigger).toHaveBeenCalledTimes(1);
  });
  it("a normal hand-off never resets the key", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    expect(reset).not.toHaveBeenCalled();
  });
  it("after a run skipped while paused, Run now resets today's key before re-triggering it", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    const [row] = await db.select().from(runs);
    // The site was paused when the run tried to start: it ended as skipped.
    await db.update(runs).set({ status: "succeeded", error: DAILY_RUN_PAUSED_MESSAGE, finishedAt: new Date() });
    trigger.mockClear();
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    const key = `key(daily:${siteId}:${row.localDate})`;
    expect(reset).toHaveBeenCalledWith("daily-run", key);
    expect(reset.mock.invocationCallOrder[0]!).toBeLessThan(trigger.mock.invocationCallOrder[0]!);
    expect(trigger).toHaveBeenCalledWith("daily-run", { runId: row.id }, { idempotencyKey: key });
    expect((await db.select().from(runs))[0]).toMatchObject({ id: row.id, status: "queued", error: null });
  });
  it("a failed key reset still hands the revived run off (best-effort)", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    await db.update(runs).set({ status: "succeeded", error: DAILY_RUN_PAUSED_MESSAGE });
    reset.mockRejectedValue(new Error("trigger down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    expect(warn).toHaveBeenCalledWith("daily run idempotency key reset failed:", "Error");
    warn.mockRestore();
  });
  it("after the run finished, says it already ran", async () => {
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=started");
    await db.update(runs).set({ status: "succeeded" });
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=exists");
  });
  it("a trigger failure leaves the run queued with enqueued_at NULL", async () => {
    trigger.mockRejectedValue(new Error("boom"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runDailyNow(siteId)).rejects.toThrow("loop=queued");
    const [row] = await db.select().from(runs);
    expect(row).toMatchObject({ status: "queued", enqueuedAt: null });
    expect(spy).toHaveBeenCalledWith("run now hand-off failed:", "Error");
    spy.mockRestore();
  });
  it("a paused site gets the paused notice and no run", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(runDailyNow(siteId)).rejects.toThrow(new RegExp(`^REDIRECT:/sites/${siteId}/loop\\?loop=paused$`));
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });
  it("non-owner and non-beta create nothing", async () => {
    state.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    await expect(runDailyNow(siteId)).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(runDailyNow(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/loop`);
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });
});
