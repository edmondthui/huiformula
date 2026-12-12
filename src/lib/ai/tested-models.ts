import type { ProviderId } from "@/lib/ai/providers";

export const TESTED_MODELS: ReadonlyArray<{
  provider: ProviderId;
  model: string;
  label: string;
}> = [];

export function isTestedModel(provider: ProviderId, model: string): boolean {
  return TESTED_MODELS.some((m) => m.provider === provider && m.model === model);
}
