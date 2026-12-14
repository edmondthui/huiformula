/** USD per million tokens. Only prices confirmed from official pages; unknown models are absent (cost = null, never 0). */
interface Price {
  input: number;
  output: number;
}

const PRICES: Record<string, Price> = {
  // checked 2026-12-14 https://aistudio.google.com/docs/pricing (Google list price, no size tiers); the OpenRouter page https://openrouter.ai/google/gemini-2.5-flash-lite lists $0.10/$0.40 among its entries
  "google/gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  // checked 2026-12-14 https://aistudio.google.com/docs/pricing
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  // checked 2026-12-14 https://platform.claude.com/docs/en/about-claude/pricing
  "claude-fable-5-2": { input: 8, output: 40 },
  // checked 2026-12-14 https://platform.claude.com/docs/en/about-claude/pricing
  "claude-opus-5-5": { input: 4, output: 20 },
  // checked 2026-12-14 https://platform.claude.com/docs/en/about-claude/pricing
  "claude-sonnet-5-5": { input: 2, output: 10 },
};

/** Estimated USD cost; `null` when the model's price is unknown. */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const price = Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
  if (!price) return null;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
