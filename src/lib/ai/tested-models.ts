import type { ProviderId } from "@/lib/ai/providers";

/** Models HUI has run end to end. Anything else shows the untested warning. */
export const TESTED_MODELS: ReadonlyArray<{
  provider: ProviderId;
  model: string;
  label: string;
}> = [
  {
    provider: "openai_compatible",
    model: "google/gemini-2.5-flash-lite",
    label: "Gemini 2.5 Flash-Lite (via OpenRouter)",
  },
];

export function isTestedModel(provider: ProviderId, model: string): boolean {
  return TESTED_MODELS.some((m) => m.provider === provider && m.model === model);
}
