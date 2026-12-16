/**
 * Daily autopilot drafting (plan 7, Task 10). After a succeeded daily run, a site with interviews
 * off gets at most one article drafted from its oldest accepted topic. Never throws; logs error
 * names only. The outcome is merged into the run's stored readout so it says what was drafted or why not.
 */
import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { monthlyTokensCommitted } from "@/lib/ai/credentials";
import { getSiteEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import { localDateAndHour } from "@/lib/daily/dispatch";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, articles, dailyReadouts, runs, sites } from "@/lib/db/schema";
import { enqueueWriteArticle } from "./enqueue";
import { articlesCountedThisMonth, markFailed, startArticle } from "./items";
import { ARTICLE_TOKEN_BUDGET, type AutopilotResult, type AutopilotSkip } from "./types";

const skipped = (reason: AutopilotSkip): AutopilotResult => ({ outcome: "skipped", reason });

export async function articleAfterRun(
  db: Db,
  runId: string,
  now: Date = new Date(),
  enqueue: (articleId: string, key: string) => Promise<void> = enqueueWriteArticle,
): Promise<AutopilotResult> {
  let interviewsOff = false;
  try {
    const [row] = await db
      .select({
        siteId: runs.siteId,
        type: runs.type,
        status: runs.status,
        accountId: sites.accountId,
        pausedAt: sites.pausedAt,
        interviewsEnabled: sites.interviewsEnabled,
        timezone: sites.timezone,
      })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .where(eq(runs.id, runId));
    if (!row || row.type !== "daily" || row.status !== "succeeded") return skipped("inactive");
    if (row.interviewsEnabled) return skipped("interviews_on");
    interviewsOff = true;

    const result = await decide(db, runId, row, now, enqueue);
    // A readout that cannot be saved must not mask what was decided (a draft may already be enqueued).
    try {
      await saveToReadout(db, runId, result);
    } catch (e) {
      console.warn("article autopilot readout failed", e instanceof Error ? e.name : "unknown");
    }
    return result;
  } catch (err) {
    console.warn("article autopilot failed", err instanceof Error ? err.name : "unknown");
    const result = skipped("error");
    if (interviewsOff) {
      try {
        await saveToReadout(db, runId, result);
      } catch (e) {
        console.warn("article autopilot readout failed", e instanceof Error ? e.name : "unknown");
      }
    }
    return result;
  }
}

async function decide(
  db: Db,
  runId: string,
  row: { siteId: string; accountId: string; pausedAt: Date | null; timezone: string },
  now: Date,
  enqueue: (articleId: string, key: string) => Promise<void>,
): Promise<AutopilotResult> {
  const { siteId, accountId, timezone } = row;
  const entitlement = await getSiteEntitlementById(db, accountId, siteId);
  if (row.pausedAt !== null || !hasPaidAccess(entitlement)) return skipped("inactive");

  const [cred] = await db.select({ cap: aiCredentials.monthlyTokenCap }).from(aiCredentials).where(eq(aiCredentials.accountId, accountId));
  if (!cred) return skipped("no_key");
  if (cred.cap !== null && (await monthlyTokensCommitted(db, accountId, now, { excludeRunId: runId })) + ARTICLE_TOKEN_BUDGET > cred.cap) {
    return skipped("token_cap");
  }

  if ((await articlesCountedThisMonth(db, siteId, timezone, now)) >= entitlement.articlesPerSite) return skipped("article_cap");

  // One a day, and none while another is queued or writing (a second run the same day would otherwise
  // create an article whose enqueue the idempotency key swallows).
  const { localDate } = localDateAndHour(timezone, now);
  const recent = await db
    .select({ status: articles.status, countsTowardCapAt: articles.countsTowardCapAt })
    .from(articles)
    .where(
      and(
        eq(articles.siteId, siteId),
        or(inArray(articles.status, ["queued", "writing"]), and(isNotNull(articles.countsTowardCapAt), gte(articles.countsTowardCapAt, new Date(now.getTime() - 48 * 3_600_000)))),
      ),
    );
  if (recent.some((a) => a.status === "queued" || a.status === "writing" || (a.countsTowardCapAt && localDateAndHour(timezone, a.countsTowardCapAt).localDate === localDate))) {
    return skipped("already_today");
  }

  const [topic] = await db
    .select({ id: articleTopics.id, title: articleTopics.title })
    .from(articleTopics)
    .leftJoin(articles, eq(articles.topicId, articleTopics.id))
    .where(and(eq(articleTopics.siteId, siteId), eq(articleTopics.status, "accepted"), eq(articleTopics.kind, "new"), isNull(articles.id)))
    .orderBy(sql`${articleTopics.decidedAt} asc nulls last`, asc(articleTopics.createdAt), asc(articleTopics.id))
    .limit(1);
  if (!topic) return skipped("no_topics");

  const started = await startArticle(db, { siteId, topicId: topic.id, articlesPerSite: entitlement.articlesPerSite, interviews: false, now });
  if (!started.ok) return skipped(started.reason === "cap" ? "article_cap" : "already_today");
  try {
    await enqueue(started.articleId, `autopilot:${siteId}:${localDate}:${started.articleId}`);
  } catch (err) {
    console.warn("article autopilot enqueue failed", err instanceof Error ? err.name : "unknown");
    await markFailed(db, started.articleId, now);
    return skipped("error");
  }
  return { outcome: "enqueued", articleId: started.articleId, title: topic.title };
}

async function saveToReadout(db: Db, runId: string, result: AutopilotResult): Promise<void> {
  await db
    .update(dailyReadouts)
    .set({ data: sql`${dailyReadouts.data} || ${JSON.stringify({ articleAutopilot: result })}::jsonb` })
    .where(eq(dailyReadouts.runId, runId));
}
