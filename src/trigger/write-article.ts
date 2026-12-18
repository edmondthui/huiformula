import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { TokenBudget } from "@/lib/ai/budget";
import { loadProviderConfig } from "@/lib/ai/credentials";
import { getModel } from "@/lib/ai/providers";
import { ARTICLE_RUN_COPY } from "@/lib/articles/copy";
import { markFailed, markWriting } from "@/lib/articles/items";
import { ARTICLE_TOKEN_BUDGET } from "@/lib/articles/types";
import { writeArticle } from "@/lib/articles/write";
import { isRetryableError } from "@/lib/audit/pipeline";
import { getSiteEntitlementById } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { articles, runs, sites } from "@/lib/db/schema";

const MAX_ATTEMPTS = 2;

export interface WriteArticlePayload {
  articleId: string;
  /** A Rewrite of an article already written: the interview was already learned from. */
  rewrite?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPayload = (p: unknown): p is WriteArticlePayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as WriteArticlePayload).articleId === "string" &&
  UUID.test((p as WriteArticlePayload).articleId) &&
  ((p as WriteArticlePayload).rewrite === undefined || typeof (p as WriteArticlePayload).rewrite === "boolean");

/** The `runs` row of this Trigger run (a retry reuses the first attempt's row). */
async function articleRun(siteId: string, articleId: string, triggerRunId: string): Promise<string> {
  const [existing] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.triggerRunId, triggerRunId), eq(runs.type, "article")));
  const at = new Date();
  if (existing) {
    await db.update(runs).set({ status: "running", error: null, finishedAt: null }).where(eq(runs.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(runs)
    .values({
      siteId,
      articleId,
      type: "article",
      mode: "paid",
      status: "running",
      tokenBudget: ARTICLE_TOKEN_BUDGET,
      triggerRunId,
      claimedBy: triggerRunId,
      startedAt: at,
      enqueuedAt: at,
    })
    .returning({ id: runs.id });
  return row.id;
}

/** The owner's writer model, on their own key (never HUI's). Null when none can be loaded. */
async function ownerWriterModel(accountId: string, siteId: string): Promise<ReturnType<typeof getModel> | null> {
  try {
    const cfg = await loadProviderConfig(db, accountId, "writer", siteId);
    return cfg ? getModel(cfg) : null;
  } catch (err) {
    // Never the message: it could carry key material.
    console.warn("article: AI key unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

async function failRun(runId: string, outcome: keyof typeof ARTICLE_RUN_COPY | "not_writable"): Promise<void> {
  await db
    .update(runs)
    .set({ status: "failed", error: outcome === "not_writable" ? ARTICLE_RUN_COPY.failed : ARTICLE_RUN_COPY[outcome], internalError: `article: ${outcome}`, finishedAt: new Date() })
    .where(eq(runs.id, runId));
}

/**
 * Writes one article (interview or autopilot) on the owner's writer model and key. Takes the
 * month's cap slot when writing starts (`markWriting`, which re-checks the cap with the site
 * locked); a ready article is stored with status `ready`; any other outcome fails the article
 * (fixed copy, slot freed; a failed Rewrite goes back to `ready` with the copy) and the run. A
 * ready outcome for an article that is no longer this run's fails the run with no owner copy.
 */
export const writeArticleTask = task({
  id: "write-article",
  machine: "small-1x",
  maxDuration: 900,
  queue: { name: "write-article", concurrencyLimit: 5 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 5_000, maxTimeoutInMs: 60_000, randomize: true },
  // Timeout, crash or retries exhausted: never leave the run or the article looking busy.
  onFailure: async ({ payload, ctx }: { payload: unknown; ctx: { run: { id: string } } }) => {
    const now = new Date();
    const failed = await db
      .update(runs)
      .set({ status: "failed", error: ARTICLE_RUN_COPY.failed, internalError: "task failed: timeout, crash or retries exhausted", finishedAt: now })
      .where(and(eq(runs.triggerRunId, ctx.run.id), eq(runs.type, "article"), inArray(runs.status, ["queued", "running"])))
      .returning({ id: runs.id });
    if (failed.length > 0 && validPayload(payload)) await markFailed(db, payload.articleId, now, { runId: failed[0].id });
  },
  run: async (payload: WriteArticlePayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [found] = await db
      .select({ siteId: articles.siteId, accountId: sites.accountId, pausedAt: sites.pausedAt })
      .from(articles)
      .innerJoin(sites, eq(sites.id, articles.siteId))
      .where(eq(articles.id, payload.articleId));
    if (!found) throw new AbortTaskRunError("article not found");
    // A paused site (over the plan's site limit) gets no writing: the article fails uncounted, no run row.
    if (found.pausedAt) {
      await markFailed(db, payload.articleId, new Date());
      return { skipped: "paused" as const };
    }
    const runId = await articleRun(found.siteId, payload.articleId, ctx.run.id);
    try {
      const { articlesPerSite } = await getSiteEntitlementById(db, found.accountId, found.siteId);
      const started = await markWriting(db, payload.articleId, runId, new Date(), articlesPerSite);
      if (started === "not_writable") {
        await failRun(runId, "not_writable");
        return { outcome: started };
      }
      if (started === "cap_full") {
        // Checked under the site lock: the article is still queued and was never counted.
        await markFailed(db, payload.articleId, new Date(), { error: ARTICLE_RUN_COPY.cap_full });
        await failRun(runId, "cap_full");
        return { outcome: started };
      }

      const [run] = await db.select({ tokenBudget: runs.tokenBudget, tokensUsed: runs.tokensUsed }).from(runs).where(eq(runs.id, runId));
      const outcome = await writeArticle(db, {
        siteId: found.siteId,
        accountId: found.accountId,
        articleId: payload.articleId,
        runId,
        // What an earlier attempt spent counts.
        budget: new TokenBudget(run.tokenBudget, run.tokensUsed),
        model: await ownerWriterModel(found.accountId, found.siteId),
        rewrite: payload.rewrite === true,
      });
      const finishedAt = new Date();
      if (outcome.status === "ready") {
        const { title, metaDescription, slug, html, brief, checklist } = outcome;
        const stored = await db
          .update(articles)
          .set({ status: "ready", title, metaDescription, slug, html, brief, checklist, error: null, updatedAt: finishedAt })
          .where(and(eq(articles.id, payload.articleId), eq(articles.status, "writing"), eq(articles.runId, runId)))
          .returning({ id: articles.id });
        if (stored.length === 0) {
          // The article was discarded or taken over by another run: nothing to tell the owner here.
          await db.update(runs).set({ status: "failed", error: null, internalError: "article: superseded", finishedAt }).where(eq(runs.id, runId));
          return { outcome: "superseded" as const };
        }
        await db.update(runs).set({ status: "succeeded", finishedAt }).where(eq(runs.id, runId));
      } else {
        await markFailed(db, payload.articleId, finishedAt, { runId, error: ARTICLE_RUN_COPY[outcome.status] });
        await failRun(runId, outcome.status);
      }
      return { outcome: outcome.status };
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      await db.update(runs).set({ internalError: `article failed: ${name}` }).where(eq(runs.id, runId));
      if (isRetryableError(err)) throw err;
      throw new AbortTaskRunError(name);
    }
  },
});
