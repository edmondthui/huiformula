import type { generateText, LanguageModel } from "ai";
import { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { runAiStep, type StepRecorder, type StepResult } from "@/lib/ai/run-ai-step";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { STEP_OUTPUT_TOKENS } from "./estimate";
import {
  ACTION_PLAN_SYSTEM,
  AI_READINESS_SYSTEM,
  BUSINESS_TYPE_SYSTEM,
  CONTENT_QUALITY_SYSTEM,
  actionPlanPrompt,
  businessTypePrompt,
  pagesPrompt,
  PROMPT_URL_MAX_CHARS,
} from "./prompts";
import type { Finding } from "./types";

const CATEGORIES = ["technical", "content", "onPage", "schema", "performance", "aiReadiness", "images"] as const;
const score = z.number().min(0).max(100);

export const BusinessTypeSchema = z.object({
  type: z.enum(["saas", "ecommerce", "local_service", "publisher", "agency", "other"]),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
});

export const ContentQualitySchema = z.object({
  pages: z.array(
    z.object({
      url: z.string(),
      score,
      eeat: z.object({
        experience: z.number().min(0).max(25),
        expertise: z.number().min(0).max(25),
        authority: z.number().min(0).max(25),
        trust: z.number().min(0).max(25),
      }),
      issues: z.array(z.string()),
    }),
  ),
});

export const AiReadinessSchema = z.object({
  pages: z.array(
    z.object({
      url: z.string(),
      score,
      answerFirst: z.boolean(),
      hasFaq: z.boolean(),
      issues: z.array(z.string()),
    }),
  ),
});

export const ActionPlanSchema = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      priority: z.enum(["critical", "high", "medium", "low"]),
      effort: z.enum(["low", "medium", "high"]),
      category: z.enum(CATEGORIES),
      findingCodes: z.array(z.string()),
      why: z.string(),
      how: z.string(),
    }),
  ),
});

export type BusinessType = z.infer<typeof BusinessTypeSchema>;
export type ActionPlanItem = z.infer<typeof ActionPlanSchema>["items"][number];

const norm = (u: string): string => u.split("#")[0]!.replace(/\/+$/, "");
const is2xx = (p: PageSnapshot): boolean => p.status >= 200 && p.status < 300;

/**
 * 2xx pages with most inbound internal links (all 2xx pages count as sources); home page always
 * first; ties by URL order. Pages with URLs over PROMPT_URL_MAX_CHARS are left out (the model
 * echoes each URL back, so it must stay short and unclipped).
 */
export function selectSamplePages(crawl: CrawlResult, n: number): PageSnapshot[] {
  if (n <= 0) return [];
  const ok = crawl.pages.filter((p) => is2xx(p) && p.url.length <= PROMPT_URL_MAX_CHARS);
  const inbound = new Map<string, number>();
  for (const p of ok) {
    for (const l of new Set(p.internalLinks.map(norm))) {
      if (l !== norm(p.url)) inbound.set(l, (inbound.get(l) ?? 0) + 1);
    }
  }
  const start = norm(crawl.startUrl);
  const home = ok.find((p) => norm(p.url) === start) ?? ok.find((p) => p.redirectChain.some((u) => norm(u) === start));
  const rest = ok
    .map((p, i) => ({ p, i, c: inbound.get(norm(p.url)) ?? 0 }))
    .filter((x) => x.p !== home)
    .sort((a, b) => b.c - a.c || a.i - b.i)
    .map((x) => x.p);
  return (home ? [home, ...rest] : rest).slice(0, n);
}

/** Mean over model entries that match a sampled URL (first entry per URL wins); null if none match. */
function meanScore(res: StepResult<{ pages: { url: string; score: number }[] }>, sample: PageSnapshot[]): number | null {
  if (res.status !== "ok") return null;
  const allowed = new Set(sample.map((p) => norm(p.url)));
  const seen = new Set<string>();
  const pages = res.value.pages.filter((p) => {
    const key = norm(p.url);
    if (!allowed.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (pages.length === 0) return null;
  return Math.round(pages.reduce((s, p) => s + p.score, 0) / pages.length);
}

export async function runAuditAiSteps(args: {
  crawl: CrawlResult;
  findings: Finding[];
  model: LanguageModel;
  budget: TokenBudget;
  recorder: StepRecorder;
  runId: string;
  sampleSize: number;
  generate?: typeof generateText;
}): Promise<{
  businessType: BusinessType | null;
  contentQuality: number | null;
  aiReadiness: number | null;
  actionPlan: ActionPlanItem[] | null;
}> {
  const { crawl, findings, model, budget, recorder, runId, generate } = args;
  const sample = selectSamplePages(crawl, args.sampleSize);
  const common = { runId, budget, model, recorder, ...(generate ? { generate } : {}) };

  // Sequential: TokenBudget is not concurrency-safe.
  // With no 2xx pages there is nothing to evaluate: never call the model for the
  // sample-based steps (their token estimate would be 0 and bypass the budget).
  const noPages = async (name: string): Promise<StepResult<never>> => {
    await recorder.record({
      runId,
      name,
      status: "failed",
      inputTokens: 0,
      outputTokens: 0,
      error: "no pages to evaluate",
    });
    return { status: "failed", reason: "no pages to evaluate" };
  };
  const empty = sample.length === 0;

  const biz = empty ? await noPages("business_type") : await runAiStep({
    ...common,
    name: "business_type",
    schema: BusinessTypeSchema,
    system: BUSINESS_TYPE_SYSTEM,
    prompt: businessTypePrompt(crawl.origin, sample),
    maxOutputTokens: STEP_OUTPUT_TOKENS.businessType,
  });
  const businessType = biz.status === "ok" ? biz.value : null;

  const cq = empty ? await noPages("content_quality") : await runAiStep({
    ...common,
    name: "content_quality",
    schema: ContentQualitySchema,
    system: CONTENT_QUALITY_SYSTEM,
    prompt: pagesPrompt(sample),
    maxOutputTokens: STEP_OUTPUT_TOKENS.contentQualityPerPage * sample.length,
  });

  const ar = empty ? await noPages("ai_readiness") : await runAiStep({
    ...common,
    name: "ai_readiness",
    schema: AiReadinessSchema,
    system: AI_READINESS_SYSTEM,
    prompt: pagesPrompt(sample),
    maxOutputTokens: STEP_OUTPUT_TOKENS.aiReadinessPerPage * sample.length,
  });

  const plan = await runAiStep({
    ...common,
    name: "action_plan",
    schema: ActionPlanSchema,
    system: ACTION_PLAN_SYSTEM,
    prompt: actionPlanPrompt(findings, businessType?.type ?? null),
    maxOutputTokens: STEP_OUTPUT_TOKENS.actionPlan,
  });

  let actionPlan: ActionPlanItem[] | null = null;
  if (plan.status === "ok") {
    const known = new Set(findings.map((f) => f.code));
    actionPlan = plan.value.items
      .map((item) => ({ ...item, findingCodes: item.findingCodes.filter((c) => known.has(c)) }))
      .filter((item) => item.findingCodes.length > 0);
  }

  return { businessType, contentQuality: meanScore(cq, sample), aiReadiness: meanScore(ar, sample), actionPlan };
}

