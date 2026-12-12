import type { CrawlResult } from "@/lib/crawl/crawler";
import type { Finding } from "../types";

export function aiReadinessChecks(crawl: CrawlResult): Finding[] {
  const findings: Finding[] = [];
  const blocked = crawl.robotsTxt.blockedAiCrawlers;
  if (blocked.length > 0) {
    findings.push({
      code: "AI_CRAWLERS_BLOCKED",
      category: "aiReadiness",
      severity: "high",
      url: null,
      message: `Your robots.txt blocks ${blocked.length} AI crawler${blocked.length === 1 ? "" : "s"}, so AI assistants cannot read your site.`,
      evidence: { blockedAiCrawlers: blocked },
    });
  }
  if (!crawl.llmsTxt.found) {
    findings.push({
      code: "NO_LLMS_TXT",
      category: "aiReadiness",
      severity: "low",
      url: null,
      message: "No llms.txt file was found, which gives AI assistants a quick guide to your site.",
      evidence: {},
    });
  }
  return findings;
}
