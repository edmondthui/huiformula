import type { RunUsage } from "@/lib/db/schema";

const BYTES_PER_GB = 1024 ** 3;

export interface CostPrices {
  triggerUsdPerSec: number;
  dbUsdPerGbMonth: number;
  dbBytes: number;
  sites: number;
}

/**
 * Pure monthly cost estimate. `usage` is the compute-bearing usage of the last 30 days (the caller
 * passes only succeeded runs: failed runs carry zeroed counters). Compute = total run seconds x the
 * Trigger.dev price per second; storage = database size in GB x the per-GB-month price;
 * per-site = (compute + storage) / sites (0 when there are no sites).
 */
export function estimateCost(usage: RunUsage[], prices: CostPrices): { perSiteMonthUsd: number; computeUsd: number; storageUsd: number } {
  const seconds = usage.reduce((sum, u) => sum + u.durationMs / 1000, 0);
  const computeUsd = seconds * prices.triggerUsdPerSec;
  const storageUsd = (prices.dbBytes / BYTES_PER_GB) * prices.dbUsdPerGbMonth;
  const perSiteMonthUsd = prices.sites > 0 ? (computeUsd + storageUsd) / prices.sites : 0;
  return { perSiteMonthUsd, computeUsd, storageUsd };
}
