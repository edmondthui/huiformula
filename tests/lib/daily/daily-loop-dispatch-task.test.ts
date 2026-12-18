import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ db: {}, sweep: vi.fn(), dispatch: vi.fn() }));
vi.mock("@trigger.dev/sdk", () => ({ schedules: { task: (cfg: unknown) => cfg }, idempotencyKeys: {}, tasks: {} }));
vi.mock("@/lib/db/client", () => ({ db: h.db }));
vi.mock("@/lib/billing/overlap", () => ({ sendOverlapAlert: vi.fn(), sweepBillingOverlaps: vi.fn() }));
vi.mock("@/lib/billing/shopify-billing", () => ({ refreshEndedShopifyBilling: h.sweep }));
vi.mock("@/lib/billing/site-limit", () => ({ sweepAgencyExtraSites: vi.fn() }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/daily/dispatch", () => ({ dailyRunKeyName: vi.fn(), dispatchDailyRuns: h.dispatch }));

import { dailyLoopDispatch } from "@/trigger/daily-loop-dispatch";

const task = dailyLoopDispatch as unknown as { cron: string; run: () => Promise<unknown> };

beforeEach(() => {
  h.sweep.mockReset().mockResolvedValue({ checked: 1, failed: 0 });
  h.dispatch.mockReset().mockResolvedValue({ created: 2 });
});
afterEach(() => vi.restoreAllMocks());

describe("daily-loop-dispatch task", () => {
  it("hourly: re-reads the stores whose cycle has ended, then dispatches the daily runs", async () => {
    expect(task.cron).toBe("7 * * * *");
    const before = Date.now();
    expect(await task.run()).toEqual({ created: 2 });
    expect(h.sweep).toHaveBeenCalledTimes(1);
    const [db, now] = h.sweep.mock.calls[0]!;
    expect(db).toBe(h.db);
    expect((now as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(h.sweep.mock.invocationCallOrder[0]!).toBeLessThan(h.dispatch.mock.invocationCallOrder[0]!);
  });

  it("a failed sweep is logged by name only and never stops the daily runs", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.sweep.mockRejectedValue(Object.assign(new Error("shpat_secret at db.secret-host"), { name: "DbDownError" }));
    expect(await task.run()).toEqual({ created: 2 });
    const logged = error.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("DbDownError");
    expect(logged).not.toMatch(/shpat_|secret-host/);
  });
});
