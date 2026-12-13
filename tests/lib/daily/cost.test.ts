import { describe, expect, it } from "vitest";
import { estimateCost } from "@/lib/daily/cost";
import type { RunUsage } from "@/lib/db/schema";

const usage = (durationMs: number): RunUsage => ({ fetches: 100, notModified: 90, bytes: 1, gscCalls: 1, psiCalls: 0, emails: 0, durationMs });

describe("estimateCost", () => {
  it("30 runs x 120 s x $0.0000338/s = $0.1217 compute", () => {
    const r = estimateCost(Array.from({ length: 30 }, () => usage(120_000)), { triggerUsdPerSec: 0.0000338, dbUsdPerGbMonth: 0, dbBytes: 0, sites: 1 });
    expect(r.computeUsd).toBeCloseTo(0.12168, 5);
    expect(r.storageUsd).toBe(0);
    expect(r.perSiteMonthUsd).toBeCloseTo(0.12168, 5);
  });
  it("storage is GB x price and per-site splits compute + storage across sites", () => {
    const r = estimateCost([usage(10_000)], { triggerUsdPerSec: 0.001, dbUsdPerGbMonth: 0.35, dbBytes: 2 * 1024 ** 3, sites: 4 });
    expect(r.computeUsd).toBeCloseTo(0.01, 8);
    expect(r.storageUsd).toBeCloseTo(0.7, 8);
    expect(r.perSiteMonthUsd).toBeCloseTo(0.1775, 8);
  });
  it("no sites gives 0 per site, not NaN", () => {
    expect(estimateCost([], { triggerUsdPerSec: 1, dbUsdPerGbMonth: 1, dbBytes: 0, sites: 0 }).perSiteMonthUsd).toBe(0);
  });
});
