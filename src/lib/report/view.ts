import { asc, eq } from "drizzle-orm";
import type { ActionPlanItem } from "@/lib/audit/ai-steps";
import { BLOCKED_REASON, NO_PAGES_REASON, ROBOTS_BLOCKED_REASON } from "@/lib/audit/pipeline";
import type { Category, Severity } from "@/lib/audit/types";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import type { Db } from "@/lib/db/client";
import type { RunMode } from "@/lib/db/schema";
import { auditReports, findings, runs, sites } from "@/lib/db/schema";

export interface NotMeasuredEntry {
  category: Category;
  reason: string;
  partial?: boolean;
}

/** One finding code with every URL it affects (site-wide findings have no URL). */
export interface FindingGroup {
  code: string;
  category: Category;
  severity: Severity;
  message: string;
  urls: string[];
  /** Number of individual findings merged into this group. */
  occurrences: number;
}

export interface AuditReportView {
  runId: string;
  siteUrl: string;
  domain: string;
  mode: RunMode;
  score: number | null;
  partial: boolean;
  /**
   * Why nothing could be measured, or null for a normal report: the site refused our crawler
   * (blocked), its robots.txt disallows HUIbot (robots), no page loaded (no_pages), or the Shopify
   * storefront is behind a password HUI doesn't have (locked).
   */
  noEvidence: NoEvidenceKind | null;
  categoryScores: Record<Category, number | null>;
  businessType: string | null;
  actionPlan: ActionPlanItem[];
  notMeasured: NotMeasuredEntry[];
  findingGroups: FindingGroup[];
}

export type NoEvidenceKind = "blocked" | "robots" | "no_pages" | "locked";

const NO_EVIDENCE: [string, NoEvidenceKind][] = [
  [BLOCKED_REASON, "blocked"],
  [ROBOTS_BLOCKED_REASON, "robots"],
  [NO_PAGES_REASON, "no_pages"],
  [STOREFRONT_LOCKED_MESSAGE, "locked"],
];

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Report for a run plus its findings grouped by code (worst severity first), or null if no report exists yet. */
export async function buildReportView(db: Db, runId: string): Promise<AuditReportView | null> {
  const [row] = await db
    .select({ report: auditReports, siteUrl: sites.url, domain: sites.domain, mode: runs.mode })
    .from(auditReports)
    .innerJoin(runs, eq(runs.id, auditReports.runId))
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(eq(auditReports.runId, runId));
  if (!row) return null;

  const rows = await db.select().from(findings).where(eq(findings.runId, runId)).orderBy(asc(findings.code), asc(findings.url));
  const groups = new Map<string, FindingGroup>();
  for (const f of rows) {
    const severity = f.severity as Severity;
    const group = groups.get(f.code);
    if (!group) {
      groups.set(f.code, {
        code: f.code,
        category: f.category as Category,
        severity,
        message: f.message,
        urls: f.url ? [f.url] : [],
        occurrences: 1,
      });
      continue;
    }
    group.occurrences += 1;
    if (SEVERITY_RANK[severity] < SEVERITY_RANK[group.severity]) group.severity = severity;
    if (f.url && !group.urls.includes(f.url)) group.urls.push(f.url);
  }

  const { report } = row;
  const notMeasured = report.notMeasured as NotMeasuredEntry[];
  return {
    runId,
    siteUrl: row.siteUrl,
    domain: row.domain,
    mode: row.mode,
    score: report.score,
    partial: report.partial,
    noEvidence: report.score === null ? (NO_EVIDENCE.find(([reason]) => notMeasured.some((n) => n.reason === reason))?.[1] ?? null) : null,
    categoryScores: report.categoryScores as Record<Category, number | null>,
    businessType: report.businessType,
    actionPlan: report.actionPlan as ActionPlanItem[],
    notMeasured,
    findingGroups: [...groups.values()].sort(
      (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.code.localeCompare(b.code),
    ),
  };
}

export interface RunOwnerView {
  siteId: string;
  mode: RunMode;
  status: "queued" | "running" | "succeeded" | "failed";
  tokensUsed: number;
  error: string | null;
  siteUrl: string;
  domain: string;
  /** Trigger.dev run id once the run was handed to Trigger; null while still queued under the cap. */
  triggerRunId: string | null;
}

/** The run if (and only if) its site belongs to `accountId`; otherwise null (caller answers 404). */
export async function getOwnedRun(db: Db, runId: string, accountId: string): Promise<RunOwnerView | null> {
  // A malformed id can never match a uuid column; avoid a driver error and answer "not found".
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) return null;
  const [row] = await db
    .select({ run: runs, siteUrl: sites.url, domain: sites.domain, accountId: sites.accountId })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(eq(runs.id, runId));
  if (!row || row.accountId !== accountId) return null;
  return {
    siteId: row.run.siteId,
    mode: row.run.mode,
    status: row.run.status,
    tokensUsed: row.run.tokensUsed,
    error: row.run.error,
    siteUrl: row.siteUrl,
    domain: row.domain,
    triggerRunId: row.run.triggerRunId,
  };
}
