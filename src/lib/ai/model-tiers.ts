import type { ProviderId } from "@/lib/ai/providers";

export interface ModelTiers {
  /** Routine work: audits, topic ideas, titles, descriptions, alt text. */
  efficient: string;
  /** Important work: articles, learning the owner's voice, interviews, section rewrites and FAQs. */
  strong: string;
}

/**
 * What "Optimize models automatically" picks for each provider, from MODEL_OPTIONS
 * (src/lib/ai/model-options.ts, checked 2026-12-15): the cheapest model for routine work, and a
 * strong but not top-priced model for writing. OpenAI-compatible addresses serve any model, so
 * they get no tiers and keep the owner's own choice.
 */
export const MODEL_TIERS: Partial<Record<ProviderId, ModelTiers>> = {
  anthropic: { efficient: "claude-haiku-5-5", strong: "claude-opus-5-5" },
  google: { efficient: "gemini-3.5-flash-lite", strong: "gemini-4-hydrogen" },
  openai: { efficient: "gpt-6-luna", strong: "gpt-6.2-sol" },
};

export function modelTiers(provider: ProviderId): ModelTiers | null {
  return MODEL_TIERS[provider] ?? null;
}
