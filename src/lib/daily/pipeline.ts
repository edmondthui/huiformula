import { createHash } from "node:crypto";
import { and, desc, eq, gt, gte, lte, max, ne, or, sql } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { selectSamplePages } from "@/lib/audit/ai-steps";
import { runChecks } from "@/lib/audit/checks";
import { CWV_FINDING_CODES, cwvFindings, type CwvResult, type fetchCwv } from "@/lib/audit/cwv";
import { AuditRunError, ROBOTS_BLOCKED_REASON, isRetryableError, recordRunFailure } from "@/lib/audit/pipeline";
import { categoryScore } from "@/lib/audit/score";
import type { Category, Finding } from "@/lib/audit/types";
import type { crawlSite } from "@/lib/crawl/crawler";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { crawlStorefront, STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import type { PageSnapshot } from "@/lib/crawl/types";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { articles, auditReports, changeItems, dailyReadouts, gscConnections, gscDailyTotals, pageChanges, runs, sites, type RunUsage } from "@/lib/db/schema";
import { analyzeGsc } from "@/lib/gsc/analyze";
import { GscRevokedError, saveGscData, type fetchGscData, type GscWindow, type refreshAccessToken } from "@/lib/gsc/client";
import { gscClient } from "@/lib/gsc/oauth";
import { diffCrawl, type PageChange } from "./diff";
import { loadPageState, savePageState } from "./page-state";
import type { DailyGsc, DailyReadout, GscHeadline } from "./readout-types";
import { DAILY_RUN_PAUSED_MESSAGE } from "./run-display";
import { dailyScore } from "./score";

export interface DailyDeps {
  db: Db;
  crawl: typeof crawlSite;
  fetchCwv: typeof fetchCwv;
  gsc: { refresh: typeof refreshAccessToken; fetch: typeof fetchGscData };
  pagespeedKey: string | null;
  now: () => Date;
  /** Identifies this execution (the Trigger run id). Only the claimer may work on / fail a run. Default "local". */
  claimId?: string;
  /** False while Trigger will retry a retryable error: the run then stays `running`. Default true. */
  isFinalAttempt?: boolean;
  /** Test seam: the fetch that unlocks a password-protected Shopify storefront. Default `safeFetch`. */
  storefrontFetch?: FetchLike;
}

export { DAILY_RUN_PAUSED_MESSAGE };
/** The only failure text a user sees for a failed daily run (R21); details stay in runs.internal_error. */
export const DAILY_RUN_FAILED_MESSAGE = "HUI could not complete today's check of this site. Something went wrong on our side.";
export const CRAWL_BLOCKED_REASON = "Crawl blocked by the site";
export const SITE_UNREACHABLE_REASON = "Site could not be reached";
export const GSC_NOT_CONNECTED = "Search Console is not connected";
export const GSC_NOT_CONFIGURED = "Search Console is not configured";
export const GSC_NO_PROPERTY = "No Search Console property selected";
export const GSC_REVOKED = "Search Console access was revoked";
export const GSC_UNAVAILABLE = "Search Console was unavailable today";
export const CONTENT_GAPS_NEED_CRAWL = "Content gaps need a crawl";
const DAILY_MAX_PAGES = 100;
const PSI_PAGES = 5;

/** True on the site's weekly full-crawl weekday (spread by site id). Pure: the pipeline also runs full when there is no page state (R3). */
export function isFullCrawlDay(siteId: string, localDate: string): boolean {
  const weekday = new Date(`${localDate}T00:00:00Z`).getUTCDay();
  return weekday === parseInt(createHash("sha256").update(siteId).digest("hex").slice(0, 8), 16) % 7;
}

export async function executeDailyRun(runId: string, deps: DailyDeps): Promise<"done" | "paused"> {
  const claimId = deps.claimId ?? "local";
  // Filled as secrets come into scope (client secret, refresh and access tokens) so a failure never stores them.
  const secrets: string[] = deps.pagespeedKey ? [deps.pagespeedKey] : [];
  try {
    return await runDaily(runId, deps, claimId, secrets);
  } catch (err) {
    const message = sanitizeError(err instanceof Error ? err.message : String(err), secrets);
    const retryable = isRetryableError(err);
    const willRetry = retryable && deps.isFinalAttempt === false;
    await recordRunFailure(deps.db, runId, { claimId, internalError: message, userError: DAILY_RUN_FAILED_MESSAGE, willRetry, now: deps.now });
    throw new AuditRunError(message, retryable);
  }
}

const keyOf = (f: Finding) => `${f.code}|${f.url ?? ""}`;
const codeOf = (key: string) => key.slice(0, key.indexOf("|"));
const is2xx = (p: PageSnapshot) => p.status >= 200 && p.status < 300;

/**
 * The run's start. One UPDATE both claims the run (a fresh run, or a retry by the same execution) and
 * requires its site not to be paused, so a pause committed after Run now's check still stops the run.
 * Returns "claimed", "paused" (the site is paused: the run ended cleanly, nothing was crawled or spent)
 * or "not_claimed" (already finished, or another execution owns it).
 */
async function claimDailyRun(db: Db, runId: string, claimId: string, at: Date): Promise<"claimed" | "paused" | "not_claimed"> {
  const claimed = await db
    .update(runs)
    .set({ status: "running", claimedBy: claimId, startedAt: at, finishedAt: null, error: null, internalError: null })
    .where(
      and(
        eq(runs.id, runId),
        or(eq(runs.status, "queued"), and(eq(runs.status, "running"), eq(runs.claimedBy, claimId))),
        sql`not exists (select 1 from ${sites} where ${sites.id} = ${runs.siteId} and ${sites.pausedAt} is not null)`,
      ),
    )
    .returning({ id: runs.id });
  if (claimed.length > 0) return "claimed";
  // Refused for a reason other than ownership? End it cleanly, only if still waiting to start (or running under this claim).
  const ended = await db
    .update(runs)
    .set({ status: "succeeded", error: DAILY_RUN_PAUSED_MESSAGE, internalError: null, finishedAt: at })
    .where(
      and(
        eq(runs.id, runId),
        or(eq(runs.status, "queued"), and(eq(runs.status, "running"), eq(runs.claimedBy, claimId))),
        sql`exists (select 1 from ${sites} where ${sites.id} = ${runs.siteId} and ${sites.pausedAt} is not null)`,
      ),
    )
    .returning({ id: runs.id });
  return ended.length > 0 ? "paused" : "not_claimed";
}

async function runDaily(runId: string, deps: DailyDeps, claimId: string, secrets: string[]): Promise<"done" | "paused"> {
  const { db } = deps;
  const startedAt = deps.now();
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.type !== "daily" || !run.localDate) throw new Error(`run ${runId} is not a daily run with a local date`);
  const localDate = run.localDate;
  const [site] = await db.select().from(sites).where(eq(sites.id, run.siteId));
  if (!site) throw new Error(`site for run ${runId} not found`);

  const claim = await claimDailyRun(db, runId, claimId, startedAt);
  if (claim === "paused") return "paused";
  if (claim === "not_claimed") return "done";

  const state = await loadPageState(db, site.id);
  const baseline = state.size === 0;
  const full = baseline || isFullCrawlDay(site.id, localDate);
  const { crawl, locked } = await crawlStorefront(
    db,
    site,
    { maxPages: DAILY_MAX_PAGES, conditional: !full, previous: state },
    deps.crawl,
    deps.storefrontFetch,
  );
  // R13: zero 2xx pages without a block (5xx, DNS, timeout, TLS) is an outage, not a site with no pages.
  // R15: robots.txt disallowing HUIbot is a block, not an outage. A storefront behind a password is a block too.
  const robotsBlocked = !locked && !crawl.blocked && crawl.robotsTxt.blocksAll;
  const reachability: DailyReadout["reachability"] = locked || crawl.blocked || robotsBlocked
    ? "blocked"
    : crawl.pages.some(is2xx)
      ? "ok"
      : "unreachable";
  const blocked = reachability !== "ok";

  const notMeasured: DailyReadout["notMeasured"] = [];
  let changes: PageChange[] = [];
  let findings: Finding[] = [];
  let measured = new Set<Category>();
  let checks: DailyReadout["checks"] = { newFindings: [], resolvedCodes: [], keys: null };
  let psiCalls = 0;
  let todayPerformance: number | null = null;

  if (blocked) {
    // Nothing was measured: no diff, no checks, no removed pages, page state left as it was.
    const reason = locked
      ? STOREFRONT_LOCKED_MESSAGE
      : robotsBlocked
        ? ROBOTS_BLOCKED_REASON
        : reachability === "blocked"
          ? CRAWL_BLOCKED_REASON
          : SITE_UNREACHABLE_REASON;
    notMeasured.push({ what: "Site checks", reason });
  } else {
    const before = new Map([...state].map(([url, s]) => [url, s.snapshot]));
    // A baseline has nothing to compare with: every page would be "new".
    changes = baseline ? [] : diffCrawl(before, crawl, { full, maxPages: DAILY_MAX_PAGES });
    ({ findings, measured } = runChecks(crawl));

    if (full && deps.pagespeedKey) {
      const urls = selectSamplePages(crawl, PSI_PAGES).map((p) => p.url);
      if (urls.length > 0) {
        psiCalls = urls.length;
        let results: CwvResult[] = [];
        try {
          results = await deps.fetchCwv(urls, deps.pagespeedKey);
        } catch {
          results = [];
        }
        const cwv = cwvFindings(results);
        findings = [...findings, ...cwv.findings];
        // Same formula as the audit: deterministic deductions averaged with the PageSpeed score.
        todayPerformance = categoryScore(findings, "performance", cwv.performanceScore !== null, cwv.performanceScore);
      }
    }
    checks = diffFindings(findings, await previousKeys(db, site.id, runId), todayPerformance !== null);
  }

  const pages = new Map(blocked ? [] : crawl.pages.filter(is2xx).map((p) => [p.url, p] as const));
  const gsc = await runGsc(deps, { siteId: site.id, localDate, pages, secrets });
  if (gsc.insights && pages.size === 0) {
    // R10: an empty page map would mark every query a gap.
    gsc.insights.contentGaps = [];
    notMeasured.push({ what: "Content gaps", reason: CONTENT_GAPS_NEED_CRAWL });
  }

  const scoredAt = deps.now();
  const lastAudit = await loadLastAudit(db, site.id);
  const performance =
    todayPerformance !== null
      ? { score: todayPerformance, measuredAt: scoredAt.toISOString() }
      : await carriedPerformance(db, site.id, runId, lastAudit);
  const computed = dailyScore({ findings, measured, performance, lastAudit, now: scoredAt });
  // R14: without today's checks a carried-only score is not a daily score; categories stay for display.
  const score = blocked ? { ...computed, score: null, partial: true } : computed;
  for (const category of Object.keys(score.categories) as Category[]) {
    if (score.categories[category] !== null) continue;
    if (category === "performance") {
      const reason =
        full && !blocked
          ? deps.pagespeedKey
            ? "PageSpeed could not measure any page"
            : "PageSpeed not configured"
          : "No PageSpeed measurement in the last 8 days";
      notMeasured.push({ what: category, reason });
    } else if (category === "content" || category === "aiReadiness") {
      notMeasured.push({ what: category, reason: lastAudit ? "Not measured in the latest audit" : "No full audit yet" });
    } else if (!blocked) {
      notMeasured.push({ what: category, reason: "Not measured" });
    }
  }

  const finishedAt = deps.now();
  const autoApplied = await autoAppliedSince(db, site.id, runId, finishedAt);
  const articlesReady = await articlesReadySince(db, site.id, runId, finishedAt);
  const usage: RunUsage = {
    fetches: crawl.stats.fetches,
    notModified: crawl.stats.notModified,
    bytes: crawl.stats.bytes,
    gscCalls: gsc.calls,
    psiCalls,
    emails: 0,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  };
  const readout: DailyReadout = {
    localDate,
    full,
    // R14: a run that stored nothing is not the baseline.
    baseline: baseline && !blocked,
    reachability,
    changes,
    regressions: changes.filter((c) => c.regression),
    checks,
    gsc: gsc.insights,
    gscNotMeasured: gsc.notMeasured,
    score,
    notMeasured,
    stats: usage,
    ...(autoApplied.length > 0 ? { autoApplied } : {}),
    ...(articlesReady.length > 0 ? { articlesReady } : {}),
  };

  // One transaction: a crash never leaves page state advanced without its readout, or a half-written run.
  await db.transaction(async (tx) => {
    const done = await tx
      .update(runs)
      .set({ status: "succeeded", finishedAt, full, usage })
      .where(and(eq(runs.id, runId), eq(runs.status, "running"), eq(runs.claimedBy, claimId)))
      .returning({ id: runs.id });
    if (done.length === 0) throw new Error(`lost the claim on run ${runId}`);
    if (!blocked) await savePageState(tx, site.id, crawl, changes, finishedAt);
    if (changes.length > 0) {
      await tx.insert(pageChanges).values(
        changes.map((c) => ({ runId, siteId: site.id, url: c.url, kind: c.kind, before: c.before, after: c.after, regression: c.regression })),
      );
    }
    await tx.insert(dailyReadouts).values({ runId, siteId: site.id, data: readout });
    await tx.update(sites).set({ lastDailySuccessAt: finishedAt, dailyFailureNotifiedAt: null }).where(eq(sites.id, site.id));
  });
  return "done";
}

/**
 * R1: today's finding keys against the previous readout's. Without a previous readout nothing is new.
 * CWV findings exist only when PageSpeed ran: on other days the previous ones are carried, not resolved.
 */
function diffFindings(findings: Finding[], prevKeys: string[] | null, performanceMeasured: boolean): DailyReadout["checks"] {
  const current = new Set(findings.map(keyOf));
  if (!performanceMeasured) {
    for (const k of prevKeys ?? []) if (CWV_FINDING_CODES.has(codeOf(k))) current.add(k);
  }
  const keys = [...current].sort();
  if (prevKeys === null) return { newFindings: [], resolvedCodes: [], keys };
  const prev = new Set(prevKeys);
  return {
    newFindings: findings.filter((f) => !prev.has(keyOf(f))),
    resolvedCodes: prevKeys.filter((k) => !current.has(k)),
    keys,
  };
}

const MAX_AUTO_APPLIED = 50;

/**
 * Items HUI applied automatically (and that are still live) after the previous succeeded daily
 * run of the site finished, up to this run.
 */
async function autoAppliedSince(db: Db, siteId: string, runId: string, until: Date): Promise<NonNullable<DailyReadout["autoApplied"]>> {
  const [prev] = await db
    .select({ at: max(runs.finishedAt) })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "succeeded"), ne(runs.id, runId)));
  const rows = await db
    .select({ id: changeItems.id, type: changeItems.type, target: changeItems.target })
    .from(changeItems)
    .where(
      and(
        eq(changeItems.siteId, siteId),
        eq(changeItems.auto, true),
        eq(changeItems.status, "applied"),
        lte(changeItems.appliedAt, until),
        ...(prev?.at ? [gt(changeItems.appliedAt, prev.at)] : []),
      ),
    )
    .orderBy(desc(changeItems.appliedAt))
    .limit(MAX_AUTO_APPLIED);
  return rows.map((r) => ({ id: r.id, type: r.type, url: r.target.url }));
}

/** Keys of the latest succeeded daily readout (other than this run) whose checks ran. */
async function previousKeys(db: Db, siteId: string, runId: string): Promise<string[] | null> {
  const [row] = await db
    .select({ data: dailyReadouts.data })
    .from(dailyReadouts)
    .innerJoin(runs, eq(runs.id, dailyReadouts.runId))
    .where(
      and(
        eq(dailyReadouts.siteId, siteId),
        ne(runs.id, runId),
        eq(runs.status, "succeeded"),
        sql`jsonb_typeof(${dailyReadouts.data}->'checks'->'keys') = 'array'`,
      ),
    )
    .orderBy(desc(runs.localDate), desc(dailyReadouts.createdAt))
    .limit(1);
  return row ? (row.data as DailyReadout).checks.keys : null;
}

type LastAudit = { categoryScores: Record<Category, number | null>; createdAt: string };

async function loadLastAudit(db: Db, siteId: string): Promise<LastAudit | null> {
  const [row] = await db
    .select({ categoryScores: auditReports.categoryScores, createdAt: auditReports.createdAt })
    .from(auditReports)
    .innerJoin(runs, eq(runs.id, auditReports.runId))
    .where(and(eq(runs.siteId, siteId), eq(runs.status, "succeeded")))
    .orderBy(desc(auditReports.createdAt))
    .limit(1);
  if (!row) return null;
  return { categoryScores: row.categoryScores as Record<Category, number | null>, createdAt: row.createdAt.toISOString() };
}

/**
 * R2: the most recent measured performance among the latest full daily readout that measured it
 * (dated by its local date) and the latest audit (dated by its creation time).
 */
async function carriedPerformance(
  db: Db,
  siteId: string,
  runId: string,
  lastAudit: LastAudit | null,
): Promise<{ score: number | null; measuredAt: string | null }> {
  const [row] = await db
    .select({ data: dailyReadouts.data, localDate: runs.localDate })
    .from(dailyReadouts)
    .innerJoin(runs, eq(runs.id, dailyReadouts.runId))
    .where(
      and(
        eq(dailyReadouts.siteId, siteId),
        ne(runs.id, runId),
        eq(runs.status, "succeeded"),
        eq(runs.full, true),
        sql`jsonb_typeof(${dailyReadouts.data}->'score'->'categories'->'performance') = 'number'`,
        // A value that was itself carried is not a measurement from that day.
        sql`not (${dailyReadouts.data}->'score'->'carried' @> '[{"category":"performance"}]'::jsonb)`,
      ),
    )
    .orderBy(desc(runs.localDate))
    .limit(1);
  const candidates: { score: number; measuredAt: string; ms: number }[] = [];
  if (row?.localDate) {
    const score = (row.data as DailyReadout).score.categories.performance;
    if (score !== null) candidates.push({ score, measuredAt: row.localDate, ms: Date.parse(`${row.localDate}T00:00:00Z`) });
  }
  const auditScore = lastAudit?.categoryScores.performance ?? null;
  if (lastAudit && auditScore !== null) {
    candidates.push({ score: auditScore, measuredAt: lastAudit.createdAt, ms: Date.parse(lastAudit.createdAt) });
  }
  const best = candidates.sort((a, b) => b.ms - a.ms)[0];
  return best ? { score: best.score, measuredAt: best.measuredAt } : { score: null, measuredAt: null };
}

/** Runs Search Console for an active connection with a property. Never throws: GSC trouble never fails the run. */
async function runGsc(
  deps: DailyDeps,
  args: { siteId: string; localDate: string; pages: ReadonlyMap<string, PageSnapshot>; secrets: string[] },
): Promise<{ insights: DailyGsc | null; notMeasured: string | null; calls: number }> {
  const { db } = deps;
  const { siteId, secrets } = args;
  const notMeasured = (reason: string) => ({ insights: null, notMeasured: reason, calls: 0 });

  const [conn] = await db.select().from(gscConnections).where(eq(gscConnections.siteId, siteId));
  if (!conn) return notMeasured(GSC_NOT_CONNECTED);
  if (conn.status === "revoked") return notMeasured(GSC_REVOKED);
  if (conn.status !== "active") return notMeasured(GSC_UNAVAILABLE);
  if (!conn.property) return notMeasured(GSC_NO_PROPERTY);
  const client = gscClient();
  if (!client) return notMeasured(GSC_NOT_CONFIGURED);
  secrets.push(client.clientSecret);

  let calls = 0;
  try {
    const refreshToken = decryptSecret(conn.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(siteId));
    secrets.push(refreshToken);
    const accessToken = await deps.gsc.refresh({ refreshToken, clientId: client.clientId, clientSecret: client.clientSecret });
    secrets.push(accessToken);
    const [last] = await db
      .select({ date: max(gscDailyTotals.date) })
      .from(gscDailyTotals)
      .where(eq(gscDailyTotals.siteId, siteId));
    const data = await deps.gsc.fetch({ accessToken, property: conn.property, today: args.localDate, lastStoredDate: last?.date ?? null });
    calls = data.calls;
    await db.transaction(async (tx) => {
      await saveGscData(tx, siteId, data, deps.now());
      await tx.update(gscConnections).set({ lastError: null }).where(eq(gscConnections.id, conn.id));
    });
    const insights = analyzeGsc(data.current, data.previous, args.pages);
    const headline = await totalsHeadline(db, siteId, data.windows);
    return { insights: { ...insights, ...headline }, notMeasured: null, calls };
  } catch (err) {
    if (err instanceof GscRevokedError) {
      await db.update(gscConnections).set({ status: "revoked", lastError: GSC_REVOKED }).where(eq(gscConnections.id, conn.id));
      return { insights: null, notMeasured: GSC_REVOKED, calls };
    }
    const message = sanitizeError(err instanceof Error ? err.message : String(err), secrets);
    await db.update(gscConnections).set({ lastError: message }).where(eq(gscConnections.id, conn.id));
    return { insights: null, notMeasured: GSC_UNAVAILABLE, calls };
  }
}

/** R9: headline clicks/impressions summed from gsc_daily_totals over each window's dates. */
async function totalsHeadline(
  db: Db,
  siteId: string,
  windows: { current: GscWindow; previous: GscWindow },
): Promise<{ clicks: GscHeadline | null; impressions: GscHeadline | null }> {
  const sum = async (w: GscWindow) => {
    const [row] = await db
      .select({
        days: sql<number>`count(*)::int`,
        clicks: sql<string | null>`sum(${gscDailyTotals.clicks})`,
        impressions: sql<string | null>`sum(${gscDailyTotals.impressions})`,
      })
      .from(gscDailyTotals)
      .where(and(eq(gscDailyTotals.siteId, siteId), gte(gscDailyTotals.date, w.start), lte(gscDailyTotals.date, w.end)));
    return row && row.days > 0 ? { clicks: Number(row.clicks), impressions: Number(row.impressions) } : null;
  };
  const current = await sum(windows.current);
  if (!current) return { clicks: null, impressions: null };
  const previous = await sum(windows.previous);
  return {
    clicks: { current: current.clicks, previous: previous?.clicks ?? null },
    impressions: { current: current.impressions, previous: previous?.impressions ?? null },
  };
}

const MAX_ARTICLES_READY = 20;

/** Articles of the site that reached `ready` (status still `ready`) after the previous succeeded daily run finished, up to this run. */
async function articlesReadySince(db: Db, siteId: string, runId: string, until: Date): Promise<NonNullable<DailyReadout["articlesReady"]>> {
  const [prev] = await db
    .select({ at: max(runs.finishedAt) })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "daily"), eq(runs.status, "succeeded"), ne(runs.id, runId)));
  const rows = await db
    .select({ id: articles.id, title: articles.title })
    .from(articles)
    .where(and(eq(articles.siteId, siteId), eq(articles.status, "ready"), lte(articles.updatedAt, until), ...(prev?.at ? [gt(articles.updatedAt, prev.at)] : [])))
    .orderBy(desc(articles.updatedAt))
    .limit(MAX_ARTICLES_READY);
  return rows.map((r) => ({ id: r.id, title: r.title ?? "Untitled article" }));
}
