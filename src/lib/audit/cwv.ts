import type { Finding } from "@/lib/audit/types";
import type { FetchLike } from "@/lib/crawl/safe-fetch";

export type CwvResult =
  | {
      url: string;
      status: "measured";
      performanceScore: number;
      lcpMs: number | null;
      inpMs: number | null;
      cls: number | null;
      source: "field" | "lab";
    }
  | { url: string; status: "not_measured"; reason: string };

const PSI_ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const TIMEOUT_MS = 60_000;
const CONCURRENCY = 2;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface PsiBody {
  loadingExperience?: { metrics?: Record<string, { percentile?: unknown } | undefined> };
  lighthouseResult?: {
    categories?: { performance?: { score?: unknown } };
    audits?: Record<string, { numericValue?: unknown } | undefined>;
  };
}

function parse(url: string, body: PsiBody): CwvResult {
  const score = num(body.lighthouseResult?.categories?.performance?.score);
  if (score === null) return { url, status: "not_measured", reason: "PageSpeed response had no performance score" };

  const field = body.loadingExperience?.metrics ?? {};
  const audits = body.lighthouseResult?.audits ?? {};
  const fieldLcp = num(field.LARGEST_CONTENTFUL_PAINT_MS?.percentile);
  const performanceScore = Math.round(score * 100);

  if (fieldLcp !== null) {
    const fieldCls = num(field.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile);
    return {
      url,
      status: "measured",
      performanceScore,
      lcpMs: fieldLcp,
      inpMs: num(field.INTERACTION_TO_NEXT_PAINT?.percentile),
      cls: fieldCls === null ? null : Math.round(fieldCls) / 100,
      source: "field",
    };
  }
  return {
    url,
    status: "measured",
    performanceScore,
    lcpMs: num(audits["largest-contentful-paint"]?.numericValue),
    inpMs: null,
    cls: num(audits["cumulative-layout-shift"]?.numericValue),
    source: "lab",
  };
}

async function measureOne(url: string, apiKey: string, fetchImpl: FetchLike): Promise<CwvResult> {
  const params = new URLSearchParams({ url, strategy: "mobile", category: "performance", key: apiKey });
  try {
    const res = await fetchImpl(`${PSI_ENDPOINT}?${params.toString()}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { url, status: "not_measured", reason: `PageSpeed API returned HTTP ${res.status}` };
    return parse(url, (await res.json()) as PsiBody);
  } catch (err) {
    // Never include err.message: it may contain the request URL (and thus the key).
    const cls = err instanceof Error ? err.name : "Error";
    return { url, status: "not_measured", reason: `PageSpeed request failed (${cls})` };
  }
}

export async function fetchCwv(
  urls: string[],
  apiKey: string,
  fetchImpl: FetchLike = (u, init) => fetch(u, init),
): Promise<CwvResult[]> {
  const results: CwvResult[] = new Array(urls.length);
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      results[i] = await measureOne(urls[i], apiKey, fetchImpl);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));
  return results;
}

/** Every finding code cwvFindings can emit (all in the performance category). */
export const CWV_FINDING_CODES: ReadonlySet<string> = new Set(["POOR_LCP", "POOR_INP", "POOR_CLS"]);

export function cwvFindings(results: CwvResult[]): { findings: Finding[]; performanceScore: number | null } {
  const findings: Finding[] = [];
  const scores: number[] = [];
  for (const r of results) {
    if (r.status !== "measured") continue;
    scores.push(r.performanceScore);
    if (r.lcpMs !== null && r.lcpMs > 4000) {
      findings.push({
        code: "POOR_LCP",
        category: "performance",
        severity: "high",
        url: r.url,
        message: `Largest Contentful Paint is ${r.lcpMs}ms (poor above 4000ms).`,
        evidence: { value: r.lcpMs, threshold: 4000, source: r.source },
      });
    }
    if (r.inpMs !== null && r.inpMs > 500) {
      findings.push({
        code: "POOR_INP",
        category: "performance",
        severity: "high",
        url: r.url,
        message: `Interaction to Next Paint is ${r.inpMs}ms (poor above 500ms).`,
        evidence: { value: r.inpMs, threshold: 500, source: r.source },
      });
    }
    if (r.cls !== null && r.cls > 0.25) {
      findings.push({
        code: "POOR_CLS",
        category: "performance",
        severity: "medium",
        url: r.url,
        message: `Cumulative Layout Shift is ${r.cls} (poor above 0.25).`,
        evidence: { value: r.cls, threshold: 0.25, source: r.source },
      });
    }
  }
  const performanceScore = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  return { findings, performanceScore };
}
