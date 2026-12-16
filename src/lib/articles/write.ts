/**
 * The writing pipeline (plan 7): topic + interview + the site's voice and story files → a finished
 * article, through voice_bootstrap (once per site) → profile_update (after an interview) → brief →
 * draft → humanize → self-review → SEO pass. Every step is one `runAiStep` on the owner's key,
 * against the article run's token budget.
 *
 * Does not change the article's status or the monthly article cap (the write-article task does);
 * its only write is appending interview learnings to the site's story and voice files.
 * AI output is untrusted: HTML passes `sanitizeSectionHtml`, text `sanitizePlainText`, the slug
 * `sanitizeSlug`; internal links must be crawled URLs of the site. Never logs prompts, messages,
 * files or article text.
 */
import * as cheerio from "cheerio";
import type { generateText, LanguageModel } from "ai";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { monthlyTokensCommitted } from "@/lib/ai/credentials";
import { dbStepRecorder, fixedErrorRecorder, runAiStep, type StepResult } from "@/lib/ai/run-ai-step";
import { sanitizePlainText, sanitizeSectionHtml, sanitizeSlug } from "@/lib/connectors/sanitize";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articles, articleTopics, interviewMessages, pageSnapshots, runSteps, runs, sites } from "@/lib/db/schema";
import { samePageKey } from "@/lib/topics/page-kind";
import type { Intent } from "@/lib/topics/types";
import { humanizeArticle, ownerQuotes, rewriteProblem } from "./humanize";
import { appendToProfile, getProfile } from "./profile";
import {
  briefPrompt,
  BRIEF_SYSTEM,
  draftPrompt,
  DRAFT_SYSTEM,
  profileUpdatePrompt,
  PROFILE_UPDATE_SYSTEM,
  reviewChecklist,
  reviewPrompt,
  REVIEW_SYSTEM,
  seoPrompt,
  SEO_SYSTEM,
} from "./prompts";
import { STORY_CAP, VOICE_CAP } from "./types";
import { buildVoice, cleanDocument } from "./voice";

export type WriteStep = "voice_bootstrap" | "profile_update" | "brief" | "draft" | "article_humanize" | "self_review" | "seo_pass";

/** Progress labels, keyed by step name (the names recorded in run_steps). */
export const WRITE_STEP_LABELS: Record<string, string> = {
  voice_bootstrap: "Reading your site",
  profile_update: "Updating your story file",
  brief: "Planning",
  draft: "Writing",
  article_humanize: "Making it sound like you",
  self_review: "Checking",
  seo_pass: "Final touches",
} satisfies Record<WriteStep, string>;

/** Output caps per step. */
export const WRITE_OUTPUT_TOKENS = { profile_update: 2_000, brief: 3_000, draft: 8_000, self_review: 10_000, seo_pass: 600 } as const;

export const TITLE_MAX = 60;
export const META_MAX = 155;
const LINKS_MAX = 6;

export const profileUpdateSchema = z.object({ voiceNotes: z.string(), storyAdditions: z.string() });
export const briefSchema = z.object({
  angle: z.string(),
  summaryPoint: z.string(),
  outline: z.array(z.object({ heading: z.string(), level: z.union([z.literal(2), z.literal(3)]), notes: z.string() })),
  useFromOwner: z.array(z.string()),
  // No max here: one extra link must not fail a paid step; cleanBrief keeps the first LINKS_MAX valid ones.
  internalLinks: z.array(z.object({ url: z.string(), anchor: z.string() })),
});
export const draftSchema = z.object({ html: z.string() });
export const reviewSchema = z.object({ html: z.string(), checklist: z.array(z.object({ item: z.string(), pass: z.boolean(), note: z.string() })) });
export const seoSchema = z.object({ title: z.string(), metaDescription: z.string(), slug: z.string() });

export type Brief = z.infer<typeof briefSchema>;
export type ChecklistItem = z.infer<typeof reviewSchema>["checklist"][number];

export interface WriteContext {
  siteUrl: string;
  language: string;
  topic: { title: string; targetQuery: string; intent: Intent; supportsUrl: string | null };
  transcript: { role: "assistant" | "owner"; content: string }[];
  voice: string;
  story: string;
  crawledUrls: string[];
}

export type WriteOutcome =
  | { status: "ready"; title: string; metaDescription: string; slug: string; html: string; brief: Brief; checklist: ChecklistItem[] }
  | { status: "failed" | "budget_hit" | "over_cap" | "no_key" };

export interface WriteArticleOptions {
  siteId: string;
  accountId: string;
  articleId: string;
  /** The article run: every step and its token use are recorded on it. */
  runId: string;
  budget: TokenBudget;
  /** The owner's writer model; null when no key could be loaded (no AI call, `no_key`). */
  model: LanguageModel | null;
  /** A rewrite of an article already written: the interview was already learned from. */
  rewrite?: boolean;
  /** Injectable for tests. */
  generate?: typeof generateText;
  now?: () => Date;
}

// ------------------------------------------------------------------ cleaning AI output

/** One line of plain text, cut to `max` characters; "" when nothing is left. */
function plain(s: string, max: number): string {
  const t = sanitizePlainText(s, Number.MAX_SAFE_INTEGER) ?? "";
  return t.length > max ? t.slice(0, max).trim() : t;
}

/** Plain text cut at a word boundary to at most `max` characters. */
function clipWords(s: string, max: number): string {
  const t = plain(s, Number.MAX_SAFE_INTEGER);
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : t.slice(0, max)).replace(/[\s,;:.–—-]+$/, "");
}

function cleanBrief(raw: Brief, crawled: Set<string>, supports: { url: string; anchor: string } | null): Brief {
  const seen = new Set<string>();
  const internalLinks: Brief["internalLinks"] = [];
  // The page a topic supports is always linked, first, and counts within LINKS_MAX.
  // Deduped by page (www, trailing slash), so a variant of a page already linked is skipped.
  if (supports) {
    seen.add(samePageKey(supports.url));
    internalLinks.push(supports);
  }
  for (const l of raw.internalLinks) {
    const url = l.url.trim();
    const anchor = plain(l.anchor, 120);
    if (internalLinks.length >= LINKS_MAX) break;
    if (!crawled.has(url) || anchor === "" || seen.has(samePageKey(url))) continue;
    seen.add(samePageKey(url));
    internalLinks.push({ url, anchor });
  }
  return {
    angle: plain(raw.angle, 500),
    summaryPoint: plain(raw.summaryPoint, 1_000),
    outline: raw.outline
      .map((o) => ({ heading: plain(o.heading, 200), level: o.level, notes: plain(o.notes, 1_000) }))
      .filter((o) => o.heading !== ""),
    useFromOwner: raw.useFromOwner.map((u) => plain(u, 1_000)).filter((u) => u !== ""),
    internalLinks,
  };
}

/** The six checklist items in order; an item the model did not return counts as not passed. */
function cleanChecklist(raw: ChecklistItem[], language: string): ChecklistItem[] {
  const key = (s: string) => plain(s, 300).toLowerCase();
  return reviewChecklist(language).map((item) => {
    const hit = raw.find((r) => key(r.item) === key(item));
    return hit ? { item, pass: hit.pass, note: plain(hit.note, 300) } : { item, pass: false, note: "Not checked." };
  });
}

/** origin + path, no query or fragment, trailing slash ignored; null when not a URL. */
function linkKey(href: string, base: string): string | null {
  try {
    const u = new URL(href, base);
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/**
 * Same-site links (relative or on the site's origin) survive only when they point at a crawled
 * live page; any other is unwrapped, keeping its text. External links stay.
 */
export function unwrapUncrawledLinks(html: string, siteUrl: string, crawledUrls: string[]): string {
  let origin: string;
  try {
    origin = new URL(siteUrl).origin;
  } catch {
    return html;
  }
  const crawled = new Set(crawledUrls.map((u) => linkKey(u, siteUrl)).filter((k): k is string => k !== null));
  const $ = cheerio.load(html, null, false);
  $("a[href]").each((_, a) => {
    const href = ($(a).attr("href") ?? "").trim();
    let target: URL;
    try {
      target = new URL(href, siteUrl);
    } catch {
      return;
    }
    if (target.origin !== origin) return;
    const key = linkKey(href, siteUrl);
    if (key !== null && crawled.has(key)) return;
    $(a).replaceWith($(a).contents());
  });
  return sanitizeSectionHtml($.html());
}

const textOf = (html: string) => cheerio.load(html, null, false).root().text().replace(/\s+/g, " ").trim();

function firstParagraph(html: string): string {
  const $ = cheerio.load(html, null, false);
  return $("p").first().text();
}

/** The lines under the voice file's "Sample sentences" heading, without bullet marks. */
export function sampleSentences(voice: string): string {
  const lines = voice.split(/\r?\n/);
  const start = lines.findIndex((l) => /^[#\s]*sample sentences/i.test(l));
  if (start < 0) return "";
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const t = line.trim();
    if (t === "") continue;
    if (!/^[-*•]/.test(t)) break;
    out.push(t.replace(/^[-*•]\s*/, ""));
  }
  return out.join("\n");
}

const noBrackets = (s: string) => s.replace(/[<>]/g, "");

// ------------------------------------------------------------------ context

/** Live (2xx) page URLs of the latest succeeded audit or daily run that stored snapshots, and the homepage's lang. */
async function latestCrawl(db: Db, siteId: string, siteUrl: string): Promise<{ urls: string[]; homeLang: string | null }> {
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
  if (!run) return { urls: [], homeLang: null };
  const rows = await db
    .select({ url: sql<string>`${pageSnapshots.data}->>'url'`, lang: sql<string | null>`${pageSnapshots.data}->>'lang'` })
    .from(pageSnapshots)
    .where(and(eq(pageSnapshots.runId, run.id), sql`(${pageSnapshots.data}->>'status')::int between 200 and 299`));
  const isRoot = (u: string) => {
    try {
      return new URL(u).pathname === "/";
    } catch {
      return false;
    }
  };
  const home = rows.find((r) => r.url === siteUrl) ?? rows.find((r) => isRoot(r.url));
  return { urls: rows.map((r) => r.url).filter(Boolean), homeLang: home?.lang ?? null };
}

/** The article language: the site's setting, else the homepage's crawled `lang`, else "en". */
const pickLanguage = (setting: string | null, homeLang: string | null): string => plain(setting ?? homeLang ?? "", 35) || "en";

/** The language a site's articles (and interviews) are written in. */
export async function siteArticleLanguage(db: Db, siteId: string): Promise<string> {
  const [site] = await db.select({ url: sites.url, articleLanguage: sites.articleLanguage }).from(sites).where(eq(sites.id, siteId));
  if (!site) return "en";
  if (site.articleLanguage) return pickLanguage(site.articleLanguage, null);
  return pickLanguage(null, (await latestCrawl(db, siteId, site.url)).homeLang);
}

// ------------------------------------------------------------------ the run

type Stop = Exclude<WriteOutcome["status"], "ready">;

/** Whether this run already appended the interview learnings (an earlier attempt of it). */
async function profileUpdatedInRun(db: Db, runId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: runSteps.id })
    .from(runSteps)
    .where(and(eq(runSteps.runId, runId), eq(runSteps.name, "profile_update"), eq(runSteps.status, "ok")))
    .limit(1);
  return Boolean(row);
}
const stopFor = (res: StepResult<unknown>): Stop => (res.status === "skipped_budget" ? "budget_hit" : "failed");

export async function writeArticle(db: Db, opts: WriteArticleOptions): Promise<WriteOutcome> {
  const now = opts.now ?? (() => new Date());
  const stop = (status: Stop): WriteOutcome => ({ status });
  const model = opts.model;
  if (!model) return stop("no_key");
  const [cred] = await db.select({ cap: aiCredentials.monthlyTokenCap }).from(aiCredentials).where(eq(aiCredentials.accountId, opts.accountId));
  if (!cred) return stop("no_key");
  if (cred.cap !== null && (await monthlyTokensCommitted(db, opts.accountId, now(), { excludeRunId: opts.runId })) + opts.budget.remaining > cred.cap) {
    return stop("over_cap");
  }

  const [row] = await db
    .select({ siteUrl: sites.url, articleLanguage: sites.articleLanguage, title: articleTopics.title, targetQuery: articleTopics.targetQuery, intent: articleTopics.intent, supportsUrl: articleTopics.supportsUrl })
    .from(articles)
    .innerJoin(articleTopics, eq(articleTopics.id, articles.topicId))
    .innerJoin(sites, eq(sites.id, articles.siteId))
    .where(and(eq(articles.id, opts.articleId), eq(articles.siteId, opts.siteId)));
  if (!row) return stop("failed");

  let profile = await getProfile(db, opts.siteId);
  if (profile.voiceBuiltAt === null) {
    const voice = await buildVoice(db, {
      siteId: opts.siteId,
      accountId: opts.accountId,
      runId: opts.runId,
      budget: opts.budget,
      model,
      ...(opts.generate ? { generate: opts.generate } : {}),
      now,
    });
    if (voice !== "built" && voice !== "too_little_text") return stop(voice);
    profile = await getProfile(db, opts.siteId);
  }

  const messages = await db
    .select({ role: interviewMessages.role, content: interviewMessages.content })
    .from(interviewMessages)
    .where(eq(interviewMessages.articleId, opts.articleId))
    .orderBy(asc(interviewMessages.createdAt), asc(interviewMessages.id));
  const answers = messages.filter((m) => m.role === "owner").map((m) => m.content.trim()).filter((a) => a !== "");

  const crawl = await latestCrawl(db, opts.siteId, row.siteUrl);
  const language = pickLanguage(row.articleLanguage, crawl.homeLang);
  const ctx: WriteContext = {
    siteUrl: row.siteUrl,
    language,
    topic: { title: row.title, targetQuery: row.targetQuery, intent: row.intent, supportsUrl: row.supportsUrl },
    transcript: messages,
    voice: profile.voice,
    story: profile.story,
    crawledUrls: crawl.urls,
  };

  // Provider error text can echo the prompt (owner text) or key material: steps store a fixed label only.
  const recorder = fixedErrorRecorder(dbStepRecorder(db));
  const step = <T>(name: WriteStep, schema: z.ZodType<T>, system: string, prompt: string, maxOutputTokens: number) =>
    runAiStep({
      name,
      runId: opts.runId,
      budget: opts.budget,
      model,
      schema,
      system,
      prompt,
      maxOutputTokens,
      recorder,
      ...(opts.generate ? { generate: opts.generate } : {}),
    });

  // profile_update: what the interview adds to the files, appended (never rewriting owner text).
  // Once per run: a Trigger retry of this run that already learned from the interview skips it.
  if (answers.length > 0 && !opts.rewrite && !(await profileUpdatedInRun(db, opts.runId))) {
    const res = await step("profile_update", profileUpdateSchema, PROFILE_UPDATE_SYSTEM, profileUpdatePrompt(ctx), WRITE_OUTPUT_TOKENS.profile_update);
    if (res.status !== "ok") return stop(stopFor(res));
    const voiceNotes = cleanDocument(res.value.voiceNotes, VOICE_CAP);
    const storyAdditions = cleanDocument(res.value.storyAdditions, STORY_CAP);
    if (voiceNotes || storyAdditions) {
      await appendToProfile(db, opts.siteId, { voice: voiceNotes, story: storyAdditions }, { topicTitle: row.title, date: now().toISOString().slice(0, 10) });
      profile = await getProfile(db, opts.siteId);
      ctx.voice = profile.voice;
      ctx.story = profile.story;
    }
  }

  const briefRes = await step("brief", briefSchema, BRIEF_SYSTEM, briefPrompt(ctx), WRITE_OUTPUT_TOKENS.brief);
  if (briefRes.status !== "ok") return stop(stopFor(briefRes));
  const brief = cleanBrief(
    briefRes.value,
    new Set(crawl.urls),
    row.supportsUrl ? { url: row.supportsUrl, anchor: plain(row.targetQuery, 120) } : null,
  );

  const draftRes = await step("draft", draftSchema, DRAFT_SYSTEM, draftPrompt(ctx, brief), WRITE_OUTPUT_TOKENS.draft);
  if (draftRes.status !== "ok") return stop(stopFor(draftRes));
  const draft = sanitizeSectionHtml(draftRes.value.html);
  if (textOf(draft) === "") return stop("failed");

  const quotes = ownerQuotes(answers).map(noBrackets);
  const voiceSample = noBrackets(answers.length > 0 ? answers.join("\n\n") : sampleSentences(profile.voice));
  const humanized = await humanizeArticle({
    runId: opts.runId,
    budget: opts.budget,
    model,
    recorder,
    html: draft,
    language,
    ...(voiceSample.trim() ? { voiceSample } : {}),
    quotes,
    ...(opts.generate ? { generate: opts.generate } : {}),
  });
  // A failed style edit keeps the draft (humanize never blocks an article); running out of budget stops it.
  if (humanized.status === "kept_draft" && humanized.reason === "budget") return stop("budget_hit");

  const reviewRes = await step("self_review", reviewSchema, REVIEW_SYSTEM, reviewPrompt(ctx, humanized.html), WRITE_OUTPUT_TOKENS.self_review);
  if (reviewRes.status !== "ok") return stop(stopFor(reviewRes));
  const reviewed = sanitizeSectionHtml(reviewRes.value.html);
  // The humanize guards apply to the review's rewrite too; on a problem the checklist is still kept.
  const kept = rewriteProblem(humanized.html, reviewed, quotes) === null ? reviewed : humanized.html;
  const html = unwrapUncrawledLinks(kept, row.siteUrl, row.supportsUrl ? [...crawl.urls, row.supportsUrl] : crawl.urls);
  const checklist = cleanChecklist(reviewRes.value.checklist, language);

  const seoRes = await step("seo_pass", seoSchema, SEO_SYSTEM, seoPrompt(ctx, html), WRITE_OUTPUT_TOKENS.seo_pass);
  if (seoRes.status !== "ok") return stop(stopFor(seoRes));
  const title = clipWords(seoRes.value.title, TITLE_MAX) || clipWords(row.title, TITLE_MAX);
  const metaDescription = clipWords(seoRes.value.metaDescription, META_MAX) || clipWords(firstParagraph(html), META_MAX);
  const slug = sanitizeSlug(seoRes.value.slug) ?? sanitizeSlug(title) ?? sanitizeSlug(row.targetQuery) ?? `article-${opts.articleId.slice(0, 8)}`;

  return { status: "ready", title, metaDescription, slug, html, brief, checklist };
}
