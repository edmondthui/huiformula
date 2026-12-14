import { estimateTokens } from "@/lib/ai/tokens";
import {
  ACTION_PLAN_SYSTEM,
  AI_READINESS_SYSTEM,
  BUSINESS_TYPE_SYSTEM,
  CONTENT_QUALITY_SYSTEM,
  MAX_ACTION_PLAN_PROMPT_TOKENS,
  PROMPT_CAPS,
  PROMPT_OVERHEAD_TOKENS,
  maxPageBlockTokens,
} from "./prompts";

/** Free audits AI-review a sample of this many pages. */
export const FREE_SAMPLE_SIZE = 3;

/** Beta audits AI-review a sample of this many pages. */
export const BETA_SAMPLE_SIZE = 8;

/**
 * maxOutputTokens per AI step (passed to the model call; counted in every estimate).
 * - business_type: one enum, a confidence and a 1-2 sentence summary (~100 tokens) -> 300.
 * - content_quality: per page the echoed URL (<= 500 chars, ~170 tokens), score, four E-E-A-T
 *   sub-scores and a handful of short issues -> 600 per sampled page.
 * - ai_readiness: per page URL, score, two booleans and short issues -> 500 per sampled page.
 * - action_plan: at most 15 items (system prompt) of title/why/how (~300 tokens each) -> 4,500.
 */
export const STEP_OUTPUT_TOKENS = {
  businessType: 300,
  contentQualityPerPage: 600,
  aiReadinessPerPage: 500,
  actionPlan: 4_500,
} as const;

/** Upper bounds on each step's estimate (estimateCallTokens of its real prompt) for a sample of n pages. */
export function maxStepEstimates(sampleSize: number): Record<"businessType" | "contentQuality" | "aiReadiness" | "actionPlan", number> {
  const n = Math.max(0, sampleSize);
  const pages = (textTokens: number) => PROMPT_OVERHEAD_TOKENS + n * maxPageBlockTokens(textTokens);
  return {
    businessType: estimateTokens(BUSINESS_TYPE_SYSTEM) + pages(PROMPT_CAPS.businessText) + STEP_OUTPUT_TOKENS.businessType,
    contentQuality:
      estimateTokens(CONTENT_QUALITY_SYSTEM) + pages(PROMPT_CAPS.text) + n * STEP_OUTPUT_TOKENS.contentQualityPerPage,
    aiReadiness: estimateTokens(AI_READINESS_SYSTEM) + pages(PROMPT_CAPS.text) + n * STEP_OUTPUT_TOKENS.aiReadinessPerPage,
    actionPlan: estimateTokens(ACTION_PLAN_SYSTEM) + MAX_ACTION_PLAN_PROMPT_TOKENS + STEP_OUTPUT_TOKENS.actionPlan,
  };
}

/**
 * Upper bound on the summed step estimates of one audit's AI steps (one attempt each) for a
 * sample of `sampleSize` pages. Derived from the prompt caps, so it holds for any site content.
 */
export function estimateAuditTokens(sampleSize: number): number {
  const m = maxStepEstimates(sampleSize);
  return m.businessType + m.contentQuality + m.aiReadiness + m.actionPlan;
}

/** estimateAuditTokens split into input and output tokens, for pricing (sums to estimateAuditTokens). */
export function estimateAuditTokenSplit(sampleSize: number): { input: number; output: number } {
  const n = Math.max(0, sampleSize);
  const output =
    STEP_OUTPUT_TOKENS.businessType +
    n * STEP_OUTPUT_TOKENS.contentQualityPerPage +
    n * STEP_OUTPUT_TOKENS.aiReadinessPerPage +
    STEP_OUTPUT_TOKENS.actionPlan;
  return { input: estimateAuditTokens(n) - output, output };
}
