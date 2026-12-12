import type { CrawlResult } from "@/lib/crawl/crawler";
import type { Category, Finding } from "../types";
import { aiReadinessChecks } from "./ai-readiness";
import { contentChecks } from "./content";
import { imageChecks } from "./images";
import { onPageChecks } from "./onpage";
import { schemaChecks } from "./schema";
import { findStartPage, is2xx } from "./shared";
import { technicalChecks } from "./technical";

export function runChecks(crawl: CrawlResult): { findings: Finding[]; measured: Set<Category> } {
  const checked = crawl.pages.filter(is2xx);
  // No evidence means nothing is measured and nothing is reported (data honesty).
  if (crawl.blocked || checked.length === 0) return { findings: [], measured: new Set() };

  const start = findStartPage(crawl, checked);
  const findings = [
    ...technicalChecks(crawl, checked),
    ...onPageChecks(crawl, checked),
    ...contentChecks(checked, start),
    ...schemaChecks(checked),
    ...imageChecks(checked),
    ...aiReadinessChecks(crawl),
  ];
  // performance is never measured here (Task 9).
  const measured = new Set<Category>(["technical", "onPage", "content", "schema", "images", "aiReadiness"]);
  return { findings, measured };
}
