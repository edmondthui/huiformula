import type { AutopilotResult } from "@/lib/articles/types";
import type { Finding } from "@/lib/audit/types";
import type { RunUsage } from "@/lib/db/schema";
import type { GscInsights } from "@/lib/gsc/analyze";
import type { ChangeType } from "@/lib/queue/types";
import type { PageChange } from "./diff";
import type { dailyScore } from "./score";

/** Headline totals from gsc_daily_totals (R9). `previous` is null when the previous window has no totals rows. */
export interface GscHeadline {
  current: number;
  previous: number | null;
}

/** GscInsights with R9 headline clicks/impressions taken from the daily totals, not the top-1000 window rows. */
export type DailyGsc = Omit<GscInsights, "clicks" | "impressions"> & {
  clicks: GscHeadline | null;
  impressions: GscHeadline | null;
};

/** The JSON stored in daily_readouts.data. */
export interface DailyReadout {
  localDate: string;
  full: boolean;
  baseline: boolean;
  /** "unreachable": zero 2xx pages without a block (R13). Checks, diff and page state are skipped unless "ok". */
  reachability: "ok" | "blocked" | "unreachable";
  changes: PageChange[];
  regressions: PageChange[];
  checks: {
    newFindings: Finding[];
    /** Finding keys (`code|url`) present in the previous readout and gone today. */
    resolvedCodes: string[];
    /** Every current finding as `code|url` (R1); null when the checks could not run (blocked crawl). */
    keys: string[] | null;
  };
  gsc: DailyGsc | null;
  gscNotMeasured: string | null;
  score: ReturnType<typeof dailyScore>;
  notMeasured: { what: string; reason: string }[];
  stats: RunUsage;
  /** Change items HUI applied automatically (owner's auto switches) since the previous readout; absent when none. */
  autoApplied?: { id: string; type: ChangeType; url: string }[];
  /** Articles that became ready since the previous readout; absent when none. */
  articlesReady?: { id: string; title: string }[];
  /** What the daily autopilot did; set after the run, only for sites with interviews off. */
  articleAutopilot?: AutopilotResult;
}
