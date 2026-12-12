import type { PageSnapshot } from "@/lib/crawl/types";
import type { Finding } from "../types";
import { duplicateGroups, pathOf } from "./shared";

const EXEMPT_PATH = /\/(contact|privacy|terms|legal|cart|checkout|login)/i;

export function contentChecks(checked: PageSnapshot[], startPage: PageSnapshot | null): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Omit<Finding, "category">) => findings.push({ category: "content", ...f });

  const nearEmpty = checked.filter((p) => p.wordCount < 50).length;
  const jsRendered = checked.length > 0 && nearEmpty / checked.length >= 0.8;

  if (jsRendered) {
    add({
      code: "JS_RENDERED_CONTENT",
      severity: "high",
      url: startPage?.url ?? checked[0]!.url,
      message: "Most pages have almost no text in their HTML, which suggests content is built by JavaScript that search engines may not see.",
      evidence: { pagesChecked: checked.length, pagesWithUnder50Words: nearEmpty },
    });
  } else {
    for (const p of checked) {
      const path = pathOf(p.url);
      if (p.wordCount >= 300 || p === startPage || path === "/" || EXEMPT_PATH.test(path)) continue;
      add({
        code: "THIN_CONTENT",
        severity: "medium",
        url: p.url,
        message: `This page has only ${p.wordCount} words, which is usually too little to rank well.`,
        evidence: { wordCount: p.wordCount },
      });
    }
  }

  for (const g of duplicateGroups(checked, (p) => p.contentHash || null)) {
    add({
      code: "DUPLICATE_CONTENT",
      severity: "medium",
      url: g.urls[0]!,
      message: `${g.urls.length} pages have identical content, which can split ranking signals between them.`,
      evidence: { contentHash: g.key, urls: g.urls },
    });
  }
  return findings;
}
