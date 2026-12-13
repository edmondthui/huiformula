import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, type LanguageModel } from "ai";

export type ProviderId = "anthropic" | "google" | "openai" | "openai_compatible";

export interface ProviderConfig {
  provider: ProviderId;
  apiKey: string;
  model: string;
  /** Required when provider is "openai_compatible". */
  baseUrl?: string;
}

const PROVIDER_IDS: readonly ProviderId[] = ["anthropic", "google", "openai", "openai_compatible"];

export function getModel(cfg: ProviderConfig): LanguageModel {
  const { apiKey, model, baseUrl: baseURL } = cfg;
  switch (cfg.provider) {
    case "anthropic":
      return createAnthropic({ apiKey, baseURL })(model);
    case "google":
      return createGoogleGenerativeAI({ apiKey, baseURL })(model);
    case "openai":
      return createOpenAI({ apiKey, baseURL })(model);
    case "openai_compatible":
      if (!baseURL) throw new Error("baseUrl is required for openai_compatible provider");
      // JSON-schema response_format: without it OpenRouter models can return the wrong JSON shape.
      return createOpenAICompatible({ name: "openai_compatible", apiKey, baseURL, supportsStructuredOutputs: true })(model);
  }
}

/** Replace every secret occurrence and key-shaped token with [redacted]. */
export function sanitizeError(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out.replace(/sk-[\w-]+/g, "[redacted]").replace(/AIza[\w-]+/g, "[redacted]");
}

export async function validateCredential(
  cfg: ProviderConfig,
  generate: typeof generateText = generateText,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generate({ model: getModel(cfg), prompt: "ping", maxOutputTokens: 1 });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeError(message, [cfg.apiKey]) };
  }
}

export function getFreeTierConfig(
  env: Record<string, string | undefined> = process.env,
): ProviderConfig {
  const provider = env.HUI_FREE_PROVIDER;
  if (!provider || !PROVIDER_IDS.includes(provider as ProviderId)) {
    throw new Error(`HUI_FREE_PROVIDER must be one of: ${PROVIDER_IDS.join(", ")}`);
  }
  const model = env.HUI_FREE_MODEL;
  if (!model) throw new Error("HUI_FREE_MODEL is required");
  const apiKey = env.HUI_FREE_API_KEY;
  if (!apiKey) throw new Error("HUI_FREE_API_KEY is required");
  const baseUrl = env.HUI_FREE_BASE_URL || undefined;
  if (provider === "openai_compatible" && !baseUrl) {
    throw new Error("HUI_FREE_BASE_URL is required when HUI_FREE_PROVIDER is openai_compatible");
  }
  return { provider: provider as ProviderId, model, apiKey, ...(baseUrl ? { baseUrl } : {}) };
}
