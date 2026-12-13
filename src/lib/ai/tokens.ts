/**
 * Conservative token estimates used for AI budget checks.
 *
 * ASCII text is counted at 3 characters per token (most tokenizers average ~4 for prose).
 * Every non-ASCII UTF-16 code unit counts as a whole token: CJK and other scripts often
 * tokenize at about one token per character, so a chars/3 rule would under-count them 3x.
 * The estimate is therefore always >= ceil(chars / 3).
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 0x80) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3) + other;
}

/** Estimate for one AI call: the full system + prompt text plus the output cap. */
export function estimateCallTokens(system: string, prompt: string, maxOutputTokens: number): number {
  return estimateTokens(system) + estimateTokens(prompt) + maxOutputTokens;
}

/**
 * Longest prefix of `text` whose estimate is <= maxTokens (an ellipsis marks a cut). Never splits
 * a surrogate pair.
 */
export function clipToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const budget = Math.max(0, maxTokens - 1); // room for the "..." marker (3 ASCII chars = 1 token)
  let ascii = 0;
  let other = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const pair = code >= 0xd800 && code <= 0xdbff && end + 1 < text.length ? 2 : 1;
    const nextAscii = code < 0x80 ? ascii + 1 : ascii;
    const nextOther = code < 0x80 ? other : other + pair;
    if (Math.ceil(nextAscii / 3) + nextOther > budget) break;
    ascii = nextAscii;
    other = nextOther;
    end += pair;
  }
  return `${text.slice(0, end)}...`;
}
