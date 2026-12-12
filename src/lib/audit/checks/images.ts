import type { PageSnapshot } from "@/lib/crawl/types";
import type { Finding } from "../types";

export function imageChecks(checked: PageSnapshot[]): Finding[] {
  const findings: Finding[] = [];
  for (const p of checked) {
    // alt="" is a deliberate decorative marker and counts as present; only a missing attribute (null) is flagged.
    const missing = p.images.filter((i) => i.alt === null);
    if (missing.length === 0) continue;
    findings.push({
      code: "MISSING_ALT",
      category: "images",
      severity: missing.length > 5 ? "medium" : "low",
      url: p.url,
      message: `${missing.length} image${missing.length === 1 ? "" : "s"} on this page ${missing.length === 1 ? "has" : "have"} no alt text, which hurts accessibility and image search.`,
      evidence: { count: missing.length, srcs: missing.slice(0, 20).map((i) => i.src) },
    });
  }
  return findings;
}
