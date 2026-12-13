/**
 * Operator script: cost of the daily loop over the last 30 days, from runs.usage and the size of
 * the daily tables.
 *
 *   DATABASE_URL=... COST_TRIGGER_USD_PER_SEC=... COST_DB_USD_PER_GB_MONTH=... pnpm cost-report
 *
 * Compute (run seconds, fetches) counts succeeded runs only: failed runs carry zeroed counters.
 * Emails count every run (failures send the failure email). A missing price prints "price not set".
 */
import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { estimateCost } from "@/lib/daily/cost";
import { getDb } from "@/lib/db/client";
import { runs, sites, type RunUsage } from "@/lib/db/schema";

const DAY_MS = 86_400_000;
const TABLES = ["page_state", "page_changes", "daily_readouts", "gsc_daily_totals", "gsc_windows"] as const;

function price(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
const usd = (n: number | null) => (n === null ? "price not set" : `$${n.toFixed(4)}`);

async function main(): Promise<void> {
  const db = getDb();
  const since = new Date(Date.now() - 30 * DAY_MS);
  const rows = await db
    .select({ siteId: runs.siteId, domain: sites.domain, status: runs.status, usage: runs.usage })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(and(isNotNull(runs.usage), gte(sql`coalesce(${runs.startedAt}, ${runs.enqueuedAt})`, since)));

  let dbBytes = 0;
  for (const t of TABLES) {
    // node-postgres result shape ({ rows }); this script only ever runs against a real Postgres.
    const res = (await db.execute(sql`SELECT pg_total_relation_size(to_regclass(${t})) AS bytes`)) as unknown as { rows: { bytes: string | null }[] };
    dbBytes += Number(res.rows[0]?.bytes ?? 0);
  }

  const triggerUsdPerSec = price("COST_TRIGGER_USD_PER_SEC");
  const dbUsdPerGbMonth = price("COST_DB_USD_PER_GB_MONTH");

  const perSite = new Map<string, { domain: string; ok: RunUsage[]; failed: number; emails: number }>();
  for (const r of rows) {
    const e = perSite.get(r.siteId) ?? { domain: r.domain, ok: [], failed: 0, emails: 0 };
    if (r.usage) e.emails += r.usage.emails;
    if (r.status === "succeeded" && r.usage) e.ok.push(r.usage);
    else e.failed += 1;
    perSite.set(r.siteId, e);
  }
  const siteCount = perSite.size;
  const all = [...perSite.values()].flatMap((e) => e.ok);
  const prices = { triggerUsdPerSec: triggerUsdPerSec ?? 0, dbUsdPerGbMonth: dbUsdPerGbMonth ?? 0, dbBytes, sites: siteCount };
  const total = estimateCost(all, prices);

  console.log("HUI daily-loop cost report, last 30 days");
  console.log("Compute and fetch figures count succeeded runs only (failed runs carry zeroed counters); emails count all runs.\n");
  for (const e of perSite.values()) {
    const c = estimateCost(e.ok, { ...prices, sites: 1, dbBytes: 0 });
    const secs = e.ok.reduce((s, u) => s + u.durationMs / 1000, 0);
    console.log(`${e.domain}: ${e.ok.length} succeeded, ${e.failed} not succeeded, ${secs.toFixed(0)} s compute, ${e.emails} emails, compute ${usd(triggerUsdPerSec === null ? null : c.computeUsd)}`);
  }
  const fetches = all.reduce((s, u) => s + u.fetches, 0);
  const notModified = all.reduce((s, u) => s + u.notModified, 0);
  console.log(`\nSites with daily runs: ${siteCount}`);
  console.log(`Compute total: ${usd(triggerUsdPerSec === null ? null : total.computeUsd)} (COST_TRIGGER_USD_PER_SEC)`);
  console.log(`Database (daily tables): ${(dbBytes / 1024 ** 2).toFixed(1)} MiB, storage ${usd(dbUsdPerGbMonth === null ? null : total.storageUsd)} per month (COST_DB_USD_PER_GB_MONTH)`);
  console.log(`Per site per month: ${usd(triggerUsdPerSec === null || dbUsdPerGbMonth === null ? null : total.perSiteMonthUsd)}`);
  console.log(`Not-modified fetches: ${fetches === 0 ? "n/a (no fetches)" : `${((notModified / fetches) * 100).toFixed(1)}% (${notModified} of ${fetches})`}`);
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(`cost-report failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
