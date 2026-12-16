import type { ProviderId } from "@/lib/ai/providers";

export interface ModelOption {
  id: string;
  label: string;
}

/**
 * Models offered in the AI key form, cheapest first. Checked 2026-12-15 against
 * https://platform.claude.com/docs/en/about-claude/models, https://aistudio.google.com/docs/models
 * and https://developers.openai.com/api/docs/models. Any other model can still be typed in.
 * OpenAI-compatible addresses serve any model, so they get no list.
 */
export const MODEL_OPTIONS: Record<ProviderId, readonly ModelOption[]> = {
  anthropic: [
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  ],
  google: [
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
    { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  ],
  openai: [
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
  ],
  openai_compatible: [],
};

/** The model a first key starts on: the provider's first (cheapest) listed model; null when it has no list. */
export function defaultModel(provider: ProviderId): string | null {
  return MODEL_OPTIONS[provider][0]?.id ?? null;
}

export function isListedModel(provider: ProviderId, model: string): boolean {
  return MODEL_OPTIONS[provider].some((m) => m.id === model);
}
