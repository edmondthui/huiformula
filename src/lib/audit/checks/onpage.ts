import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Finding } from "../types";
import { duplicateGroups, trimSlash } from "./shared";

export function onPageChecks(crawl: CrawlResult, checked: PageSnapshot[]): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Omit<Finding, "category">) => findings.push({ category: "onPage", ...f });

  for (const p of checked) {
    const title = p.title?.trim() ?? "";
    if (!title) {
      add({ code: "MISSING_TITLE", severity: "high", url: p.url, message: "This page has no title, which is the main headline search engines show for it.", evidence: {} });
    } else if (title.length < 30 || title.length > 60) {
      add({
        code: "TITLE_LENGTH",
        severity: "low",
        url: p.url,
        message: `This page's title is ${title.length} characters; aim for 30 to 60 so it displays fully in search results.`,
        evidence: { title, length: title.length },
      });
    }

    const desc = p.metaDescription?.trim() ?? "";
    if (!desc) {
      add({ code: "MISSING_META_DESC", severity: "medium", url: p.url, message: "This page has no meta description, so search engines will pick their own snippet.", evidence: {} });
    } else if (desc.length < 70 || desc.length > 160) {
      add({
        code: "META_DESC_LENGTH",
        severity: "low",
        url: p.url,
        message: `This page's meta description is ${desc.length} characters; aim for 70 to 160 so it displays fully in search results.`,
        evidence: { metaDescription: desc, length: desc.length },
      });
    }

    if (p.h1.length === 0) {
      add({ code: "MISSING_H1", severity: "medium", url: p.url, message: "This page has no main heading (H1), which helps search engines understand its topic.", evidence: {} });
    } else if (p.h1.length > 1) {
      add({ code: "MULTIPLE_H1", severity: "low", url: p.url, message: `This page has ${p.h1.length} main headings (H1); using just one makes its topic clearer.`, evidence: { h1: p.h1 } });
    }
  }

  for (const g of duplicateGroups(checked, (p) => p.title?.trim().toLowerCase() || null)) {
    add({
      code: "DUPLICATE_TITLE",
      severity: "medium",
      url: g.urls[0]!,
      message: `${g.urls.length} pages share the same title, which makes them hard for search engines to tell apart.`,
      evidence: { title: g.key, urls: g.urls },
    });
  }
  for (const g of duplicateGroups(checked, (p) => p.metaDescription?.trim().toLowerCase() || null)) {
    add({
      code: "DUPLICATE_META_DESC",
      severity: "low",
      url: g.urls[0]!,
      message: `${g.urls.length} pages share the same meta description, so their search snippets look identical.`,
      evidence: { metaDescription: g.key, urls: g.urls },
    });
  }

  const broken = new Map<string, number>();
  for (const p of crawl.pages) if (p.status >= 400) broken.set(trimSlash(p.url), p.status);
  if (broken.size > 0) {
    for (const p of checked) {
      const links = [...new Set(p.internalLinks.map(trimSlash))].filter((l) => broken.has(l));
      if (links.length === 0) continue;
      add({
        code: "BROKEN_INTERNAL_LINK",
        severity: "high",
        url: p.url,
        message: `This page links to ${links.length} internal page${links.length === 1 ? "" : "s"} that return errors.`,
        evidence: { links: links.slice(0, 20).map((href) => ({ href, status: broken.get(href) })), count: links.length },
      });
    }
  }
  return findings;
}
