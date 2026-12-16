import type { generateText, LanguageModel } from "ai";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { TokenBudget } from "@/lib/ai/budget";
import { sanitizeError } from "@/lib/ai/providers";
import type { StepRecorder } from "@/lib/ai/run-ai-step";
import type { crawlSite } from "@/lib/crawl/crawler";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { crawlStorefront, STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { PAUSED_RUN_MESSAGE } from "@/lib/daily/run-display";
import type { Db } from "@/lib/db/client";
import { auditReports, findings as findingsTable, pageSnapshots, runs, sites } from "@/lib/db/schema";
import { releaseFreeAuditClaim } from "@/lib/free-audit/claim";
import { runAuditAiSteps, selectSamplePages } from "./ai-steps";
import { BETA_SAMPLE_SIZE, FREE_SAMPLE_SIZE } from "./estimate";
import { runChecks } from "./checks";
import { cwvFindings, fetchCwv as fetchCwvImpl, type CwvResult } from "./cwv";
import { categoryScore, computeScore, WEIGHTS } from "./score";
import type { Category, Finding } from "./types";

export type AuditStage = "crawling" | "checking" | "speed" | "ai_review" | "scoring";

export interface AuditDeps {
  db: Db;
  crawl: typeof crawlSite;
  fetchCwv: typeof fetchCwvImpl;
  model: LanguageModel;
  recorder: StepRecorder;
  pagespeedKey: string | null;
  now: () => Date;
  /** Test seam: forwarded to runAuditAiSteps. */
  generate?: typeof generateText;
  /** Extra secrets (e.g. the provider API key) to scrub from the stored error. */
  secrets?: string[];
  /** Identifies this execution (the Trigger run id). Only the claimer may work on / fail a run. Default "local". */
  claimId?: string;
  /** False while Trigger will retry a retryable error: the run then stays `running`. Default true. */
  isFinalAttempt?: boolean;
  /** Called at the start of each phase that runs. Its errors are swallowed: progress reporting never fails a run. */
  onStage?: (stage: AuditStage) => void | Promise<void>;
  /** Test seam: the fetch that unlocks a password-protected Shopify storefront. Default `safeFetch`. */
  storefrontFetch?: FetchLike;
}

export interface NotMeasuredEntry {
  category: Category;
  reason: string;
  /** True when the category is still scored from deterministic checks but its AI review is missing. */
  partial?: true;
}

/**
 * Marks a run failed with a fixed, secret-free message (misconfiguration is never retryable)
 * and releases its free-audit claim in the same transaction.
 */
export async function failRunMisconfigured(db: Db, runId: string, now: () => Date, message = "Audit service misconfigured"): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    const failed = await tx
      .update(runs)
      .set({ status: "failed", error: message, internalError: message, finishedAt: at })
      .where(and(eq(runs.id, runId), ne(runs.status, "succeeded")))
      .returning({ id: runs.id });
    if (failed.length > 0) await releaseFreeAuditClaim(tx, runId, at);
  });
}

/**
 * onFailure handler: a run whose task died (timeout, crash, exhausted retries) is not left
 * queued/running; its free-audit claim is released. Never touches succeeded/failed runs.
 */
export async function markRunAbandoned(
  db: Db,
  runId: string,
  now: () => Date = () => new Date(),
  message = "Audit did not complete",
): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    const failed = await tx
      .update(runs)
      .set({ status: "failed", error: message, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: at })
      .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"])))
      .returning({ id: runs.id });
    if (failed.length > 0) await releaseFreeAuditClaim(tx, runId, at);
  });
}

/**
 * Thrown by executeAudit AFTER the run row has been marked `failed` (sanitized
 * error). `retryable` tells the Trigger task whether another attempt makes sense.
 * A retried attempt re-enters executeAudit, which resets the run to `running`.
 */
export class AuditRunError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "AuditRunError";
  }
}

const CATEGORIES = Object.keys(WEIGHTS) as Category[];
export const BLOCKED_REASON = "Crawl blocked by the site (bot protection or access denied)";
export const ROBOTS_BLOCKED_REASON = "robots.txt blocks HUIbot from this site";
export const NO_PAGES_REASON = "No pages could be fetched successfully";
/** The only failure text a user sees for a pipeline error (R21); details stay in runs.internal_error. */
export const RUN_FAILED_MESSAGE = "HUI could not complete this audit. Something went wrong on our side while checking the site.";
const NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET"]);
const CHUNK = 500;

/** 429 / 5xx from a provider or fetch, or a network/timeout failure. */
export function isRetryableError(err: unknown): boolean {
  if (err instanceof AuditRunError) return err.retryable;
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: unknown; status?: unknown; code?: unknown; name?: unknown; cause?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : null;
  if (status !== null) return status === 429 || status >= 500;
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) return true;
  return e.cause !== undefined && e.cause !== err ? isRetryableError(e.cause) : false;
}

function chunks<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

/** Run modes the worker can execute: free and beta on HUI's own key, paid on the owner's key only. */
export function isSupportedRunMode(mode: string): boolean {
  return mode === "free" || mode === "beta" || mode === "paid";
}

/**
 * Runs the audit. Returns "paused" when a paid audit was refused because its site is paused (over the
 * plan's site limit): the run ended cleanly as skipped, nothing was crawled or spent. Else "done".
 */
export async function executeAudit(runId: string, deps: AuditDeps): Promise<"done" | "paused"> {
  const { db } = deps;
  const claimId = deps.claimId ?? "local";
  try {
    return await runAudit(runId, deps, claimId);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const secrets = [...(deps.secrets ?? []), ...(deps.pagespeedKey ? [deps.pagespeedKey] : [])];
    const message = sanitizeError(raw, secrets);
    const retryable = isRetryableError(err);
    const willRetry = retryable && deps.isFinalAttempt === false;
    await recordRunFailure(db, runId, { claimId, internalError: message, userError: RUN_FAILED_MESSAGE, willRetry, now: deps.now });
    throw new AuditRunError(message, retryable);
  }
}

/**
 * Records a pipeline failure on a run. Only the claimer may touch the row, and never a succeeded
 * run. While Trigger will retry, only internal_error is updated and the run stays `running`;
 * otherwise the run is failed with fixed user copy (R21) and its free-audit claim released (R17).
 * Never throws: a failure to record must not hide the original error.
 */
export async function recordRunFailure(
  db: Db,
  runId: string,
  args: { claimId: string; internalError: string; userError: string; willRetry: boolean; now: () => Date },
): Promise<void> {
  const { claimId, internalError, userError, willRetry } = args;
  const mine = and(eq(runs.id, runId), ne(runs.status, "succeeded"), eq(runs.claimedBy, claimId));
  try {
    const at = args.now();
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(runs)
        .set(willRetry ? { internalError } : { status: "failed", error: userError, internalError, finishedAt: at })
        .where(mine)
        .returning({ id: runs.id });
      // The run has ended failed: give the free audit back (R17). No-op for runs without a claim.
      if (!willRetry && updated.length > 0) await releaseFreeAuditClaim(tx, runId, at);
    });
  } catch {
    // Could not even record the failure; the caller still surfaces the original error.
  }
}

const sitePaused = sql`exists (select 1 from ${sites} where ${sites.id} = ${runs.siteId} and ${sites.pausedAt} is not null)`;

/**
 * Atomic claim: a fresh run, or a retry attempt by the same execution. Anything else
 * (succeeded, failed, owned by another execution) returns false and must do no work.
 * A paid audit is claimed only while its site is not paused (over the plan's site limit), so a
 * pause committed before the claim stops it (see `endPausedAudit`).
 */
export async function claimRun(db: Db, runId: string, claimId: string, at: Date): Promise<boolean> {
  const claimed = await db
    .update(runs)
    .set({ status: "running", claimedBy: claimId, startedAt: at, finishedAt: null, error: null, internalError: null })
    .where(
      and(
        eq(runs.id, runId),
        or(eq(runs.status, "queued"), and(eq(runs.status, "running"), eq(runs.claimedBy, claimId))),
        or(ne(runs.mode, "paid"), sql`not ${sitePaused}`),
      ),
    )
    .returning({ id: runs.id });
  return claimed.length > 0;
}

/**
 * Ends a paid audit whose site is paused, before it ran: stored as `succeeded` with
 * PAUSED_RUN_MESSAGE (shown as "skipped", like a paused daily run), no retry. Leaving queued/running
 * releases its budget from the owner's monthly cap (`monthlyTokensCommitted`); it spent nothing.
 * Only a run still waiting to start (or running under this claim). True when it ended the run.
 */
export async function endPausedAudit(db: Db, runId: string, claimId: string, at: Date): Promise<boolean> {
  const ended = await db
    .update(runs)
    .set({ status: "succeeded", error: PAUSED_RUN_MESSAGE, internalError: null, finishedAt: at })
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.mode, "paid"),
        or(eq(runs.status, "queued"), and(eq(runs.status, "running"), eq(runs.claimedBy, claimId))),
        sitePaused,
      ),
    )
    .returning({ id: runs.id });
  return ended.length > 0;
}

async function runAudit(runId: string, deps: AuditDeps, claimId: string): Promise<"done" | "paused"> {
  const { db } = deps;
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error(`run ${runId} not found`);
  const [site] = await db.select().from(sites).where(eq(sites.id, run.siteId));
  if (!site) throw new Error(`site for run ${runId} not found`);

  if (!(await claimRun(db, runId, claimId, deps.now()))) {
    // Refused because a paid audit's site is paused? End it cleanly as skipped.
    return (await endPausedAudit(db, runId, claimId, deps.now())) ? "paused" : "done";
  }

  const stage = async (name: AuditStage) => {
    try {
      await deps.onStage?.(name);
    } catch {
      // Progress is best-effort.
    }
  };

  const free = run.mode === "free"; // beta (and paid) get the full 100 pages and 8 sample pages
  await stage("crawling");
  const { crawl, locked } = await crawlStorefront(db, site, { maxPages: free ? 25 : 100 }, deps.crawl, deps.storefrontFetch);
  const ok = crawl.pages.filter((p) => p.status >= 200 && p.status < 300);

  const notMeasured: NotMeasuredEntry[] = [];
  let findings: Finding[] = [];
  let measured = new Set<Category>();
  let performanceScore: number | null = null;
  let businessType: string | null = null;
  let contentQuality: number | null = null;
  let aiReadiness: number | null = null;
  let actionPlan: unknown[] = [];

  const stepStatus = new Map<string, string>();
  const noEvidence = locked || crawl.blocked || ok.length === 0;
  // robots.txt disallowing HUIbot leaves no pages and no error statuses: say so, not "no pages".
  const noEvidenceReason = locked
    ? STOREFRONT_LOCKED_MESSAGE
    : crawl.blocked
      ? BLOCKED_REASON
      : crawl.robotsTxt.blocksAll
        ? ROBOTS_BLOCKED_REASON
        : NO_PAGES_REASON;

  if (!noEvidence) {
    await stage("checking");
    const checks = runChecks(crawl);
    findings = checks.findings;
    measured = checks.measured;

    let cwvResults: CwvResult[] = [];
    let performanceReason = "PageSpeed not configured";
    if (deps.pagespeedKey) {
      await stage("speed");
      performanceReason = "PageSpeed could not measure any page";
      const urls = selectSamplePages(crawl, 5).map((p) => p.url);
      try {
        cwvResults = await deps.fetchCwv(urls, deps.pagespeedKey);
      } catch {
        cwvResults = [];
      }
      const cwv = cwvFindings(cwvResults);
      findings = [...findings, ...cwv.findings];
      performanceScore = cwv.performanceScore;
    }
    if (performanceScore === null) notMeasured.push({ category: "performance", reason: performanceReason });

    const recorder: StepRecorder = {
      record: (step) => {
        stepStatus.set(step.name, step.status);
        return deps.recorder.record(step);
      },
    };
    await stage("ai_review");
    const ai = await runAuditAiSteps({
      crawl,
      findings,
      model: deps.model,
      budget: new TokenBudget(run.tokenBudget, run.tokensUsed),
      recorder,
      runId,
      sampleSize: free ? FREE_SAMPLE_SIZE : BETA_SAMPLE_SIZE,
      ...(deps.generate ? { generate: deps.generate } : {}),
    });
    businessType = ai.businessType?.type ?? null;
    contentQuality = ai.contentQuality;
    aiReadiness = ai.aiReadiness;
    actionPlan = ai.actionPlan ?? [];
  }

  await stage("scoring");
  const cats: Record<Category, number | null> = {
    technical: categoryScore(findings, "technical", measured.has("technical")),
    content: categoryScore(findings, "content", measured.has("content") || contentQuality !== null, contentQuality),
    onPage: categoryScore(findings, "onPage", measured.has("onPage")),
    schema: categoryScore(findings, "schema", measured.has("schema")),
    performance: categoryScore(findings, "performance", performanceScore !== null, performanceScore),
    aiReadiness: categoryScore(findings, "aiReadiness", measured.has("aiReadiness") || aiReadiness !== null, aiReadiness),
    images: categoryScore(findings, "images", measured.has("images")),
  };
  for (const category of CATEGORIES) {
    if (cats[category] === null && !notMeasured.some((n) => n.category === category)) {
      notMeasured.push({ category, reason: noEvidence ? noEvidenceReason : "Not measured" });
    }
  }
  if (noEvidence) {
    // Rewrite so every category carries the blocked / no-pages reason.
    for (const n of notMeasured) n.reason = noEvidenceReason;
  }
  let aiPartial = false;
  if (!noEvidence) {
    const aiGaps: [Category, string, string, number | null][] = [
      ["content", "content_quality", "content quality", contentQuality],
      ["aiReadiness", "ai_readiness", "AI citation readiness", aiReadiness],
    ];
    for (const [category, step, label, value] of aiGaps) {
      if (value !== null || cats[category] === null) continue;
      const lead = stepStatus.get(step) === "skipped_budget" ? "AI review skipped: token budget reached" : "AI review failed";
      notMeasured.push({ category, reason: `${lead} \u2014 ${label} not assessed`, partial: true });
      aiPartial = true;
    }
  }
  const { score, partial } = computeScore(cats);

  // One transaction: a crash can never leave a half-written report marked succeeded.
  await db.transaction(async (tx) => {
    for (const rows of chunks(crawl.pages.map((p) => ({ runId, url: p.url, data: p })))) {
      await tx.insert(pageSnapshots).values(rows);
    }
    for (const rows of chunks(
      findings.map((f) => ({
        runId,
        code: f.code,
        category: f.category,
        severity: f.severity,
        url: f.url,
        message: f.message,
        evidence: f.evidence,
      })),
    )) {
      await tx.insert(findingsTable).values(rows);
    }
    await tx.insert(auditReports).values({
      runId,
      score,
      partial: score === null || partial || aiPartial,
      categoryScores: cats,
      businessType,
      actionPlan,
      notMeasured,
    });
    const at = deps.now();
    await tx.update(runs).set({ status: "succeeded", finishedAt: at }).where(eq(runs.id, runId));
    // Blocked / no pages: nothing was measured, so the free audit is given back (R17).
    if (noEvidence) await releaseFreeAuditClaim(tx, runId, at);
  });
  return "done";
}
