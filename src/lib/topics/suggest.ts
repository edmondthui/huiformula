/**
 * AI article-topic suggestions on the account owner's own key (plan 6, Task 2).
 *
 * - Runs only when the owner has a key (`ai_credentials`) and, with a monthly cap set,
 *   `monthlyTokensCommitted + TOPICS_TOKEN_BUDGET <= monthlyTokenCap` (this run's own budget is
 *   excluded from the committed sum: the constant stands for it). HUI's own key is never used.
 * - One AI call, through `runAiStep` against the run's token budget.
 * - AI output is untrusted: every text field passes `sanitizePlainText` and its length limit; a
 *   value the sanitizer would change is dropped, never stored cleaned-up. One bad topic drops
 *   only itself. Topics whose query matches an existing topic (any status) or an earlier topic in
 *   the batch are dropped.
 * - Coverage is checked in code, not taken on the AI's word (plan 8): a topic for a query an
 *   existing page covers (GSC ranks it, or its title, H1 or slug is the query) becomes `improve`
 *   for that page when it is an article or plain page, or a `new` topic that supports it
 *   otherwise. One open improve topic per page.
 * - Logs carry error names only: never prompts, page text, keys or search queries.
 */
import type { generateText, LanguageModel } from "ai";
import { and, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { getActiveKey, monthlyTokensCommitted } from "@/lib/ai/credentials";
import { dbStepRecorder, fixedErrorRecorder, runAiStep } from "@/lib/ai/run-ai-step";
import { sanitizePlainText } from "@/lib/connectors/sanitize";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { siteSitemapUrls } from "@/lib/crawl/sitemap-urls";
import { SITEMAP_MAX_URLS } from "@/lib/crawl/sitemap";
import { isSameSite } from "@/lib/crawl/url";
import type { Db } from "@/lib/db/client";
import { articleTopics, auditReports, gscWindows, pageSnapshots, runs, sites } from "@/lib/db/schema";
import { topicsPrompt, TOPICS_SYSTEM } from "./prompts";
import { BLOG_LIKE_SQL, IMPROVABLE, isUnderBase, pageKind, samePageKey, slugKey, type PageKind } from "./page-kind";
import { INTENTS, queryKey, TOPIC_KINDS, TOPIC_LIMITS, type Intent, type TopicKind } from "./types";

export const TOPICS_TOKEN_BUDGET = 60_000;
export const TOPICS_OUTPUT_TOKENS = 6_000;
/** Context caps. */
export const TOPIC_CONTEXT_CAPS = { pages: 100, h2sPerPage: 5, sitemapOnly: 300, queries: 50 } as const;

export type TopicsOutcome = "ran" | "no_key" | "over_cap" | "budget_hit" | "failed";

export interface TopicContext {
  siteUrl: string;
  businessType: string | null;
  pages: { url: string; title: string | null; h1: string | null; h2s: string[]; kind: PageKind }[];
  /** Sitemap URLs that are not in `pages`. */
  sitemapOnly: string[];
  /** Queries past the first page, with their best-ranking page: for the prompt. */
  queries: { query: string; impressions: number; position: number; page: string }[];
  /** queryKey → best-ranking page, for every GSC query: for the coverage checks only. */
  ranking: Map<string, { page: string; position: number }>;
  existingQueries: string[];
  /** samePageKeys of not-rejected improve topics. */
  takenTargets: string[];
}

export const topicSchema = z.object({
  topics: z
    .array(
      z.object({
        title: z.string(),
        targetQuery: z.string(),
        intent: z.enum(INTENTS),
        reason: z.string(),
        kind: z.enum(TOPIC_KINDS),
        existingUrl: z.string().nullable(),
      }),
    ),
  // No min/max on the list: Gemini refuses a bounded array of objects ("too many states for serving").
  // Only the first TOPICS_MAX_PER_RUN are kept, and an empty list fails the run (suggestTopics).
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

export interface ValidTopic {
  title: string;
  targetQuery: string;
  queryKey: string;
  intent: Intent;
  reason: string;
  kind: TopicKind;
  targetUrl: string | null;
  supportsUrl: string | null;
}

interface KnownPage {
  url: string;
  kind: PageKind;
  /** Query keys of the page's title and H1 (crawled pages only). */
  textKeys: string[];
  slug: string;
}

/**
 * Every page the site is known to have, by samePageKey: crawled first (their URL is canonical), then
 * sitemap, then GSC. URLs outside the site's base path (another GitHub project site) are not its pages.
 */
function knownPages(ctx: TopicContext): Map<string, KnownPage> {
  const known = new Map<string, KnownPage>();
  const add = (url: string, title: string | null, h1: string | null) => {
    if (!isUnderBase(url, ctx.siteUrl)) return;
    const key = samePageKey(url);
    if (known.has(key)) return;
    const textKeys = [title, h1].map((t) => (t ? queryKey(t) : "")).filter((k) => k !== "");
    known.set(key, { url, kind: pageKind(url, ctx.siteUrl), textKeys, slug: slugKey(url) });
  };
  for (const p of ctx.pages) add(p.url, p.title, p.h1);
  for (const url of ctx.sitemapOnly) add(url, null, null);
  for (const r of ctx.ranking.values()) add(r.page, null, null);
  return known;
}

/** The known page an AI-given URL (absolute, or a path on the site) names; null when none. */
function knownByUrl(known: Map<string, KnownPage>, raw: string | null, siteUrl: string): KnownPage | null {
  if (!raw || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim(), siteUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return known.get(samePageKey(url.href)) ?? null;
}

/**
 * The AI's topics that pass `cleanTopicFields`, with coverage checked in code: an improve topic
 * must name a known page; a new topic for a query a known page covers (GSC ranking, or title/H1/slug
 * equal to the query) is aimed at that page. Articles and plain pages become improve targets; any
 * other page kind makes the topic a new article that supports it. Drops repeated queries and a
 * second improve topic for one page (in the batch, or open from an earlier run).
 */
export function validateTopics(raw: z.infer<typeof topicSchema>["topics"], ctx: TopicContext): ValidTopic[] {
  const takenQueries = new Set(ctx.existingQueries.map(queryKey));
  const takenTargets = new Set(ctx.takenTargets);
  const known = knownPages(ctx);
  const out: ValidTopic[] = [];
  for (const t of raw) {
    const res = cleanTopicFields(t);
    if (!res.ok) continue;
    const key = res.value.queryKey;

    let target: KnownPage | null = null;
    if (t.kind === "improve") {
      target = knownByUrl(known, t.existingUrl, ctx.siteUrl);
      if (!target) continue;
    } else {
      const ranked = ctx.ranking.get(key);
      target = ranked ? (known.get(samePageKey(ranked.page)) ?? null) : null;
      if (!target) {
        for (const p of known.values()) {
          if (p.slug === key || p.textKeys.includes(key)) {
            target = p;
            break;
          }
        }
      }
    }

    let kind: TopicKind = "new";
    let targetUrl: string | null = null;
    let supportsUrl: string | null = null;
    if (target && IMPROVABLE.includes(target.kind)) {
      kind = "improve";
      targetUrl = target.url;
    } else if (target) {
      supportsUrl = target.url;
    }

    if (takenQueries.has(key)) continue;
    const targetKey = targetUrl ? samePageKey(targetUrl) : null;
    if (targetKey !== null && takenTargets.has(targetKey)) continue;
    takenQueries.add(key);
    if (targetKey !== null) takenTargets.add(targetKey);
    out.push({ ...res.value, intent: t.intent, kind, targetUrl, supportsUrl });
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

const PATH_RE = "^https?://[^/?#]+([^?#]*)";

/** Up to 100 live (2xx) pages from the latest succeeded audit or daily run that stored snapshots; blog-like first, then shortest URLs. */
async function latestPages(db: Db, siteId: string, siteUrl: string): Promise<TopicContext["pages"]> {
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
  const url = sql<string>`${pageSnapshots.data}->>'url'`;
  const rows = await db
    .select({
      url,
      title: sql<string | null>`${pageSnapshots.data}->>'title'`,
      h1: sql<string | null>`${pageSnapshots.data}->'h1'->>0`,
      h2: sql<unknown>`${pageSnapshots.data}->'h2'`,
    })
    .from(pageSnapshots)
    .where(and(eq(pageSnapshots.runId, run.id), sql`${status} between 200 and 299`))
    .orderBy(
      sql`(coalesce(substring(${url} from ${PATH_RE}), '') ~* ${BLOG_LIKE_SQL}) desc`,
      sql`length(${pageSnapshots.url})`,
      pageSnapshots.url,
    )
    .limit(TOPIC_CONTEXT_CAPS.pages);
  return rows.map((r) => ({
    url: r.url,
    title: r.title ?? null,
    h1: r.h1 ?? null,
    h2s: Array.isArray(r.h2) ? r.h2.filter((h): h is string => typeof h === "string" && h.trim() !== "").slice(0, TOPIC_CONTEXT_CAPS.h2sPerPage) : [],
    kind: pageKind(r.url, siteUrl),
  }));
}

/** An http(s) URL on the site's own host (www ignored), under its base path. */
const isSitePage = (u: string, siteUrl: string) => {
  try {
    const p = new URL(u).protocol;
    return (p === "http:" || p === "https:") && isSameSite(u, siteUrl) && isUnderBase(u, siteUrl);
  } catch {
    return false;
  }
};

/**
 * From the current GSC window: per query, summed impressions, best position and that row's page
 * (a crawled page's URL when it is the same page; pages on other hosts are ignored). `queries` keeps those past the first page, by
 * impressions, at most 50; `ranking` keeps every query's best page by query key.
 */
async function gscQueries(
  db: Db,
  siteId: string,
  siteUrl: string,
  canonical: (url: string) => string,
): Promise<{ queries: TopicContext["queries"]; ranking: TopicContext["ranking"] }> {
  const ranking: TopicContext["ranking"] = new Map();
  const [window] = await db
    .select({ rows: gscWindows.rows })
    .from(gscWindows)
    .where(and(eq(gscWindows.siteId, siteId), eq(gscWindows.window, "current")));
  if (!window) return { queries: [], ranking };
  // `position` is the query's overall best; `page`/`pagePosition` come from its best on-site row only.
  const byQuery = new Map<string, { query: string; impressions: number; position: number; page: string; pagePosition: number }>();
  for (const row of window.rows) {
    if (typeof row.query !== "string" || row.query.trim() === "") continue;
    if (!Number.isFinite(row.impressions) || !Number.isFinite(row.position)) continue;
    const page = typeof row.page === "string" && isSitePage(row.page, siteUrl) ? canonical(row.page) : "";
    let entry = byQuery.get(row.query);
    if (!entry) {
      entry = { query: row.query, impressions: 0, position: row.position, page: "", pagePosition: Infinity };
      byQuery.set(row.query, entry);
    }
    entry.impressions += row.impressions;
    entry.position = Math.min(entry.position, row.position);
    if (page !== "" && row.position < entry.pagePosition) {
      entry.page = page;
      entry.pagePosition = row.position;
    }
  }
  for (const q of byQuery.values()) {
    const key = queryKey(q.query);
    if (key === "" || q.page === "") continue;
    const best = ranking.get(key);
    if (!best || q.pagePosition < best.position) ranking.set(key, { page: q.page, position: q.pagePosition });
  }
  const queries = [...byQuery.values()]
    .map(({ query, impressions, position, page }) => ({ query, impressions, position, page }))
    .filter((q) => q.position > 10)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, TOPIC_CONTEXT_CAPS.queries);
  return { queries, ranking };
}

/**
 * Sitemap URLs read per topics run, before ranking by kind and the sitemapOnly cap: everything the
 * loader collects, so a store whose sitemap lists thousands of products first keeps its blog posts.
 */
const SITEMAP_READ_MAX = SITEMAP_MAX_URLS;
/** Which sitemap-only pages the prompt sees first, by kind. */
const SITEMAP_KIND_ORDER: readonly PageKind[] = ["article", "page", "collection", "product", "home", "other"];

export async function buildTopicContext(db: Db, siteId: string, opts: { fetchImpl?: FetchLike } = {}): Promise<TopicContext> {
  const [site] = await db.select({ url: sites.url }).from(sites).where(eq(sites.id, siteId));
  const siteUrl = site?.url ?? "";
  const [businessType, pages, sitemap, existing, taken] = await Promise.all([
    latestBusinessType(db, siteId),
    latestPages(db, siteId, siteUrl),
    siteUrl ? siteSitemapUrls(siteUrl, { max: SITEMAP_READ_MAX, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }) : Promise.resolve([]),
    // Newest first: the prompt shows only the first PROMPT_EXISTING_MAX; dedupe checks them all.
    db
      .select({ q: articleTopics.targetQuery })
      .from(articleTopics)
      .where(eq(articleTopics.siteId, siteId))
      .orderBy(desc(articleTopics.createdAt), desc(articleTopics.id)),
    db
      .select({ key: articleTopics.targetKey })
      .from(articleTopics)
      .where(and(eq(articleTopics.siteId, siteId), eq(articleTopics.kind, "improve"), ne(articleTopics.status, "rejected"), isNotNull(articleTopics.targetKey))),
  ]);

  // A GSC or sitemap URL for a crawled page is that page: the crawled URL is canonical.
  const crawled = new Map(pages.map((p) => [samePageKey(p.url), p.url]));
  const canonical = (url: string) => crawled.get(samePageKey(url)) ?? url;
  const seen = new Set(crawled.keys());
  // Shopify lists products first: rank by kind (posts and pages first, stable) before the cap.
  const sitemapOnly: string[] = [];
  for (const url of sitemap) {
    if (!isSitePage(url, siteUrl)) continue;
    const key = samePageKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    sitemapOnly.push(url);
  }
  const rank = new Map(sitemapOnly.map((u) => [u, SITEMAP_KIND_ORDER.indexOf(pageKind(u, siteUrl))]));
  sitemapOnly.sort((a, b) => rank.get(a)! - rank.get(b)!);
  sitemapOnly.length = Math.min(sitemapOnly.length, TOPIC_CONTEXT_CAPS.sitemapOnly);
  const { queries, ranking } = await gscQueries(db, siteId, siteUrl, canonical);
  return {
    siteUrl,
    businessType,
    pages,
    sitemapOnly,
    queries,
    ranking,
    existingQueries: existing.map((r) => r.q),
    takenTargets: taken.map((r) => r.key).filter((k): k is string => k !== null),
  };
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
  /** Injectable for tests: reads the site's sitemap. Default: safeFetch. */
  fetchImpl?: FetchLike;
  now?: () => Date;
}

export async function suggestTopics(db: Db, opts: SuggestTopicsOptions): Promise<{ outcome: TopicsOutcome; inserted: number }> {
  const none = (outcome: TopicsOutcome) => ({ outcome, inserted: 0 });
  const now = opts.now ?? (() => new Date());
  const model = opts.model;
  if (!model) return none("no_key");
  const cred = await getActiveKey(db, opts.accountId, opts.siteId);
  if (!cred) return none("no_key");
  // Other queued/running paid runs' unspent budgets count too (not this run's own: TOPICS_TOKEN_BUDGET stands for it).
  if (cred.cap !== null && (await monthlyTokensCommitted(db, opts.accountId, now(), { excludeRunId: opts.runId })) + TOPICS_TOKEN_BUDGET > cred.cap) {
    return none("over_cap");
  }

  const ctx = await buildTopicContext(db, opts.siteId, opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {});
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
  if (!parsed.success || parsed.data.topics.length === 0) return none("failed");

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
        kind: t.kind,
        targetUrl: t.targetUrl,
        targetKey: t.targetUrl ? samePageKey(t.targetUrl) : null,
        supportsUrl: t.supportsUrl,
        source: "ai" as const,
        status: "suggested" as const,
        sourceRunId: opts.runId,
        createdAt: at,
        updatedAt: at,
      })),
    )
    // No target: a conflict on either unique index (query key, or one open improve topic per page,
    // e.g. a concurrent run) skips that row instead of failing the batch.
    .onConflictDoNothing()
    .returning({ id: articleTopics.id });
  return { outcome: "ran", inserted: inserted.length };
}
