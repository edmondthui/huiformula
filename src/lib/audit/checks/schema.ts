import type { PageSnapshot } from "@/lib/crawl/types";
import type { Finding } from "../types";

export function schemaChecks(checked: PageSnapshot[]): Finding[] {
  const findings: Finding[] = [];
  const hasValid = checked.some((p) => p.jsonLd.some((b) => b.error === null && b.parsed !== null));
  if (!hasValid) {
    findings.push({
      code: "NO_STRUCTURED_DATA",
      category: "schema",
      severity: "medium",
      url: null,
      message: "No valid structured data (JSON-LD) was found on any page, so search engines get fewer details about your content.",
      evidence: { pagesChecked: checked.length },
    });
  }
  for (const p of checked) {
    const errors = p.jsonLd.filter((b) => b.error !== null).map((b) => b.error);
    if (errors.length === 0) continue;
    findings.push({
      code: "INVALID_JSON_LD",
      category: "schema",
      severity: "high",
      url: p.url,
      message: `This page has ${errors.length} structured data block${errors.length === 1 ? "" : "s"} that cannot be read, so search engines will ignore them.`,
      evidence: { errors, count: errors.length },
    });
  }
  return findings;
}
