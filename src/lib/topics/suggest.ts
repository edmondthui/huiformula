/**
 * AI article-topic suggestions on the account owner's own key (plan 6, Task 2).
 *
 * - Runs only when the owner has a key (`ai_credentials`) and, with a monthly cap set,
 *   `monthlyTokensCommitted + TOPICS_TOKEN_BUDGET <= monthlyTokenCap` (this run's own budget is
 *   excluded from the committed sum: the constant stands for it). HUI's own key is never used.
 * - One AI call, through `runAiStep` against the run's token budget.
 * - AI output is untrusted: every text field passes `sanitizePlainText` and its length limit; a
 *   value the sanitizer would change is dropped, never stored cleaned-up. One bad topic drops
 *   only itself. Topics whose query matches an existing topic (any status), an existing page's
 *   title or H1, or an earlier topic in the batch are dropped.
 * - Logs carry error names only: never prompts, page text, keys or search queries.
 */
import type { generateText, LanguageModel } from "ai";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { monthlyTokensCommitted } from "@/lib/ai/credentials";
import { dbStepRecorder, fixedErrorRecorder, runAiStep } from "@/lib/ai/run-ai-step";
import { sanitizePlainText } from "@/lib/connectors/sanitize";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, auditReports, gscWindows, pageSnapshots, runs, sites } from "@/lib/db/schema";
import { topicsPrompt, TOPICS_SYSTEM } from "./prompts";
import { INTENTS, queryKey, TOPIC_LIMITS, type Intent } from "./types";

export const TOPICS_TOKEN_BUDGET = 40_000;
export const TOPICS_OUTPUT_TOKENS = 4_000;
/** Context caps. */
export const TOPIC_CONTEXT_CAPS = { pages: 40, queries: 50 } as const;

export type TopicsOutcome = "ran" | "no_key" | "over_cap" | "budget_hit" | "failed";

export interface TopicContext {
  siteUrl: string;
  businessType: string | null;
  pages: { url: string; title: string | null; h1: string | null }[];
  queries: { query: string; impressions: number; position: number }[];
  existingQueries: string[];
}

export const topicSchema = z.object({
  topics: z
    .array(z.object({ title: z.string(), targetQuery: z.string(), intent: z.enum(INTENTS), reason: z.string() }))
    .min(1)
    // Room above the 25 asked for, so one extra item does not discard a paid batch; only the first 25 are kept.
    .max(40),
});

/** The most topics one run stores. */
export const TOPICS_MAX_PER_RUN = 25;

export interface CleanTopic {
  title: string;
  targetQuery: string;
  queryKey: string;
  reason: string;
}

export type CleanTopicResult = { ok: true; value: CleanTopic } | { ok: false; reason: "invalid" | "too_long" };

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** One plain-text field: "" when blank, null when the sanitizer would change it. */
function plainField(value: string): string | null {
  const collapsed = collapse(value);
  if (collapsed === "") return "";
  const clean = sanitizePlainText(value, Number.MAX_SAFE_INTEGER);
  return clean === collapsed ? clean : null;
}

/**
 * Validates one topic's text fields (AI output or typed by the owner). Whitespace runs are
 * collapsed; anything else the sanitizer would change makes the topic `invalid`, as does an empty
 * title or query or a query with no letters or digits. The query is lowercased; the reason may be empty.
 */
export function cleanTopicFields(input: { title: string; targetQuery: string; reason: string }): CleanTopicResult {
  const title = plainField(input.title);
  const query = plainField(input.targetQuery);
  const reason = plainField(input.reason);
  if (title === null || query === null || reason === null || title === "" || query === "") return { ok: false, reason: "invalid" };
  const targetQuery = query.toLowerCase();
  const key = queryKey(targetQuery);
  if (key === "") return { ok: false, reason: "invalid" };
  if (title.length > TOPIC_LIMITS.title || targetQuery.length > TOPIC_LIMITS.query || reason.length > TOPIC_LIMITS.reason) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, value: { title, targetQuery, queryKey: key, reason } };
}

/** The AI's topics that pass `cleanTopicFields` and are new: not an existing query, page title or H1, or an earlier topic. */
export function validateTopics(
  raw: z.infer<typeof topicSchema>["topics"],
  ctx: TopicContext,
): { title: string; targetQuery: string; queryKey: string; intent: Intent; reason: string }[] {
  const taken = new Set(ctx.existingQueries.map(queryKey));
  for (const p of ctx.pages) {
    for (const text of [p.title, p.h1]) {
      const key = text ? queryKey(text) : "";
      if (key !== "") taken.add(key);
    }
  }
  const out: { title: string; targetQuery: string; queryKey: string; intent: Intent; reason: string }[] = [];
  for (const t of raw) {
    const res = cleanTopicFields(t);
    if (!res.ok || taken.has(res.value.queryKey)) continue;
    taken.add(res.value.queryKey);
    out.push({ ...res.value, intent: t.intent });
  }
  return out;
}

// ------------------------------------------------------------------ context

async function latestBusinessType(db: Db, siteId: string): Promise<string | null> {
  const [row] = await db
    .select({ type: auditReports.businessType })
    .from(auditReports)
    .innerJoin(runs, eq(runs.id, auditReports.runId))
    .where(and(eq(runs.siteId, siteId), isNotNull(auditReports.businessType)))
    .orderBy(desc(auditReports.createdAt))
    .limit(1);
  return row?.type ?? null;
}

/** Up to 40 live (2xx) pages from the latest succeeded audit or daily run that stored snapshots; shortest URLs first. */
async function latestPages(db: Db, siteId: string): Promise<TopicContext["pages"]> {
  const [run] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.siteId, siteId),
        eq(runs.status, "succeeded"),
        inArray(runs.type, ["audit", "daily"]),
        sql`exists (select 1 from ${pageSnapshots} where ${pageSnapshots.runId} = ${runs.id})`,
      ),
    )
    .orderBy(sql`coalesce(${runs.finishedAt}, ${runs.startedAt}) desc nulls last`)
    .limit(1);
  if (!run) return [];
  const status = sql`(${pageSnapshots.data}->>'status')::int`;
  const rows = await db
    .select({
      url: sql<string>`${pageSnapshots.data}->>'url'`,
      title: sql<string | null>`${pageSnapshots.data}->>'title'`,
      h1: sql<string | null>`${pageSnapshots.data}->'h1'->>0`,
    })
    .from(pageSnapshots)
    .where(and(eq(pageSnapshots.runId, run.id), sql`${status} between 200 and 299`))
    .orderBy(sql`length(${pageSnapshots.url})`, pageSnapshots.url)
    .limit(TOPIC_CONTEXT_CAPS.pages);
  return rows.map((r) => ({ url: r.url, title: r.title ?? null, h1: r.h1 ?? null }));
}

/** Current-window queries whose best position is past the first page, by impressions, at most 50. */
async function underRankingQueries(db: Db, siteId: string): Promise<TopicContext["queries"]> {
  const [window] = await db
    .select({ rows: gscWindows.rows })
    .from(gscWindows)
    .where(and(eq(gscWindows.siteId, siteId), eq(gscWindows.window, "current")));
  if (!window) return [];
  const byQuery = new Map<string, { query: string; impressions: number; position: number }>();
  for (const row of window.rows) {
    if (typeof row.query !== "string" || row.query.trim() === "") continue;
    if (!Number.isFinite(row.impressions) || !Number.isFinite(row.position)) continue;
    const entry = byQuery.get(row.query);
    if (entry) {
      entry.impressions += row.impressions;
      entry.position = Math.min(entry.position, row.position);
    } else {
      byQuery.set(row.query, { query: row.query, impressions: row.impressions, position: row.position });
    }
  }
  return [...byQuery.values()]
    .filter((q) => q.position > 10)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, TOPIC_CONTEXT_CAPS.queries);
}

export async function buildTopicContext(db: Db, siteId: string): Promise<TopicContext> {
  const [[site], businessType, pages, queries, existing] = await Promise.all([
    db.select({ url: sites.url }).from(sites).where(eq(sites.id, siteId)),
    latestBusinessType(db, siteId),
    latestPages(db, siteId),
    underRankingQueries(db, siteId),
    // Newest first: the prompt shows only the first PROMPT_EXISTING_MAX; dedupe checks them all.
    db
      .select({ q: articleTopics.targetQuery })
      .from(articleTopics)
      .where(eq(articleTopics.siteId, siteId))
      .orderBy(desc(articleTopics.createdAt), desc(articleTopics.id)),
  ]);
  return { siteUrl: site?.url ?? "", businessType, pages, queries, existingQueries: existing.map((r) => r.q) };
}

// ------------------------------------------------------------------ the run

export interface SuggestTopicsOptions {
  siteId: string;
  accountId: string;
  /** The topics run: its step and token use are recorded on it. */
  runId: string;
  budget: TokenBudget;
  /** The owner's model; null when no key could be loaded (no AI call, `no_key`). */
  model: LanguageModel | null;
  /** Injectable for tests. */
  generate?: typeof generateText;
  now?: () => Date;
}

export async function suggestTopics(db: Db, opts: SuggestTopicsOptions): Promise<{ outcome: TopicsOutcome; inserted: number }> {
  const none = (outcome: TopicsOutcome) => ({ outcome, inserted: 0 });
  const now = opts.now ?? (() => new Date());
  const model = opts.model;
  if (!model) return none("no_key");
  const [cred] = await db.select({ cap: aiCredentials.monthlyTokenCap }).from(aiCredentials).where(eq(aiCredentials.accountId, opts.accountId));
  if (!cred) return none("no_key");
  // Other queued/running paid runs' unspent budgets count too (not this run's own: TOPICS_TOKEN_BUDGET stands for it).
  if (cred.cap !== null && (await monthlyTokensCommitted(db, opts.accountId, now(), { excludeRunId: opts.runId })) + TOPICS_TOKEN_BUDGET > cred.cap) {
    return none("over_cap");
  }

  const ctx = await buildTopicContext(db, opts.siteId);
  const res = await runAiStep({
    name: "topics",
    runId: opts.runId,
    budget: opts.budget,
    model,
    schema: topicSchema,
    system: TOPICS_SYSTEM,
    prompt: topicsPrompt(ctx),
    maxOutputTokens: TOPICS_OUTPUT_TOKENS,
    // Provider error text can echo the prompt (site data) or key material: the step stores a fixed label only.
    recorder: fixedErrorRecorder(dbStepRecorder(db)),
    ...(opts.generate ? { generate: opts.generate } : {}),
  });
  if (res.status === "skipped_budget") return none("budget_hit");
  if (res.status !== "ok") return none("failed");
  // The SDK validates against the schema; checked again here so nothing unexpected gets through.
  const parsed = topicSchema.safeParse(res.value);
  if (!parsed.success) return none("failed");

  const topics = validateTopics(parsed.data.topics, ctx).slice(0, TOPICS_MAX_PER_RUN);
  if (topics.length === 0) return { outcome: "ran", inserted: 0 };
  const at = now();
  const inserted = await db
    .insert(articleTopics)
    .values(
      topics.map((t) => ({
        siteId: opts.siteId,
        title: t.title,
        targetQuery: t.targetQuery,
        queryKey: t.queryKey,
        intent: t.intent,
        reason: t.reason,
        source: "ai" as const,
        status: "suggested" as const,
        sourceRunId: opts.runId,
        createdAt: at,
        updatedAt: at,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: articleTopics.id });
  return { outcome: "ran", inserted: inserted.length };
}
