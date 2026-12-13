import { categoryScore, computeScore } from "@/lib/audit/score";
import type { Category, Finding } from "@/lib/audit/types";

/** A carried performance value older than this is not used. */
export const PERFORMANCE_MAX_AGE_MS = 8 * 86_400_000;
const RECOMPUTED: Category[] = ["technical", "onPage", "schema", "images"];
const FROM_AUDIT: Category[] = ["content", "aiReadiness"];

/** Parses an ISO timestamp or a YYYY-MM-DD date (taken as midnight UTC); NaN when invalid. */
function toMs(at: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00Z` : at);
}

/**
 * The daily score. Deterministic-check categories are recomputed from today's findings; the
 * AI-judged categories come from the latest audit with its date; performance is today's PageSpeed
 * value, or a carried one up to 8 days old. A null category is left out and makes it partial.
 * `now` (default: the current time) dates the performance value: older than `now` is carried.
 */
export function dailyScore(args: {
  findings: Finding[];
  measured: Set<Category>;
  performance: { score: number | null; measuredAt: string | null };
  lastAudit: { categoryScores: Record<Category, number | null>; createdAt: string } | null;
  now?: Date;
}): {
  score: number | null;
  partial: boolean;
  categories: Record<Category, number | null>;
  carried: { category: Category; from: string }[];
} {
  const now = (args.now ?? new Date()).getTime();
  const categories = {} as Record<Category, number | null>;
  const carried: { category: Category; from: string }[] = [];

  for (const category of RECOMPUTED) {
    categories[category] = categoryScore(args.findings, category, args.measured.has(category));
  }
  for (const category of FROM_AUDIT) {
    const value = args.lastAudit?.categoryScores[category] ?? null;
    categories[category] = value;
    if (value !== null && args.lastAudit) carried.push({ category, from: args.lastAudit.createdAt });
  }

  const { score: perf, measuredAt } = args.performance;
  const at = measuredAt === null ? NaN : toMs(measuredAt);
  const usable = perf !== null && Number.isFinite(at) && now - at <= PERFORMANCE_MAX_AGE_MS;
  categories.performance = usable ? perf : null;
  if (usable && at < now) carried.push({ category: "performance", from: measuredAt! });

  const { score, partial } = computeScore(categories);
  return { score, partial, categories, carried };
}
