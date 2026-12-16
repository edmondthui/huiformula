import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, type LanguageModel } from "ai";
import { guardedAiFetch } from "./base-url";

export type ProviderId = "anthropic" | "google" | "openai" | "openai_compatible";

export interface ProviderConfig {
  provider: ProviderId;
  apiKey: string;
  model: string;
  /** Required when provider is "openai_compatible". */
  baseUrl?: string;
  /**
   * Set for an account owner's key: the address is theirs, so every request goes through
   * `guardedAiFetch` (public https hosts only, private addresses refused at connect time).
   */
  guardBaseUrl?: boolean;
}

/** Providers whose address the owner may set. The others always use the provider's own. */
export const BASE_URL_PROVIDERS: readonly ProviderId[] = ["openai_compatible"];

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
      return createOpenAICompatible({
        name: "openai_compatible",
        apiKey,
        baseURL,
        supportsStructuredOutputs: true,
        ...(cfg.guardBaseUrl ? { fetch: guardedAiFetch } : {}),
      })(model);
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

/** Fixed copy for a key that didn't pass the check. What the provider said is never shown: it can echo the request or the address's reply. */
export const KEY_CHECK_FAILED = "HUI couldn't confirm this key. Check the key, the model name and the address, then try again.";
export const KEY_REJECTED = "The provider didn't accept this key. Check the key and try again.";
export const MODEL_NOT_FOUND = "The provider doesn't know this model. Check the model name.";
export const BASE_URL_BLOCKED = "The base URL must be a public https:// host name.";

/** The error, or anything in its `cause` chain, that says HUI refused the address. */
function blocked(err: unknown): boolean {
  for (let e = err, i = 0; e instanceof Error && i < 5; e = e.cause, i++) if (e.name === "BlockedRequestError") return true;
  return false;
}

export async function validateCredential(
  cfg: ProviderConfig,
  generate: typeof generateText = generateText,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generate({ model: getModel(cfg), prompt: "ping", maxOutputTokens: 1 });
    return { ok: true };
  } catch (err) {
    console.warn("AI key check failed:", err instanceof Error ? err.name : "unknown error");
    if (blocked(err)) return { ok: false, error: BASE_URL_BLOCKED };
    const status = (err as { statusCode?: unknown } | null)?.statusCode;
    if (status === 401 || status === 403) return { ok: false, error: KEY_REJECTED };
    if (status === 404) return { ok: false, error: MODEL_NOT_FOUND };
    return { ok: false, error: KEY_CHECK_FAILED };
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
  // Only OpenAI-style providers take an address here: a base URL left over from an earlier
  // openai_compatible setup must never send a Google or Anthropic key to that address.
  const baseUrl = provider === "openai" || provider === "openai_compatible" ? env.HUI_FREE_BASE_URL || undefined : undefined;
  if (provider === "openai_compatible" && !baseUrl) {
    throw new Error("HUI_FREE_BASE_URL is required when HUI_FREE_PROVIDER is openai_compatible");
  }
  return { provider: provider as ProviderId, model, apiKey, ...(baseUrl ? { baseUrl } : {}) };
}
