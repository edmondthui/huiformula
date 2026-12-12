import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Finding } from "../types";
import { findStartPage, hasNoindex, trimSlash } from "./shared";

export function technicalChecks(crawl: CrawlResult, checked: PageSnapshot[]): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Omit<Finding, "category">) => findings.push({ category: "technical", ...f });
  const start = findStartPage(crawl, checked);

  for (const p of crawl.pages) {
    if (p.status >= 400) {
      add({
        code: "BROKEN_PAGE",
        severity: "high",
        url: p.url,
        message: `This page returns an error (HTTP ${p.status}) instead of loading.`,
        evidence: { status: p.status },
      });
    }
  }

  for (const p of checked) {
    if (p.redirectChain.length >= 2) {
      add({
        code: "REDIRECT_CHAIN",
        severity: "medium",
        url: p.url,
        message: `This page is reached through ${p.redirectChain.length} redirects in a row, which slows visitors and search engines down.`,
        evidence: { chain: p.redirectChain, length: p.redirectChain.length },
      });
    }
    if (p.mixedContent.length > 0) {
      add({
        code: "MIXED_CONTENT",
        severity: "medium",
        url: p.url,
        message: "This secure page loads some resources over insecure HTTP, which browsers may block or warn about.",
        evidence: { resources: p.mixedContent.slice(0, 20), count: p.mixedContent.length },
      });
    }
    if (!p.canonical) {
      add({
        code: "MISSING_CANONICAL",
        severity: "low",
        url: p.url,
        message: "This page does not declare a canonical URL, so search engines may treat duplicate versions as separate pages.",
        evidence: {},
      });
    }
  }

  if (start && hasNoindex(start)) {
    add({
      code: "NOINDEX_HOME",
      severity: "critical",
      url: start.url,
      message: "Your home page tells search engines not to index it, so your site cannot appear in search results.",
      evidence: { robotsMeta: start.robotsMeta, xRobotsTag: start.xRobotsTag },
    });
  }

  const inSitemap = new Set(crawl.sitemap.urls.map(trimSlash));
  for (const p of checked) {
    if (p === start || !hasNoindex(p) || !inSitemap.has(trimSlash(p.url))) continue;
    add({
      code: "NOINDEX_PAGE",
      severity: "high",
      url: p.url,
      message: "This page is listed in your sitemap but tells search engines not to index it, which sends contradictory signals.",
      evidence: { robotsMeta: p.robotsMeta, xRobotsTag: p.xRobotsTag },
    });
  }

  if (!crawl.sitemap.found) {
    add({
      code: "NO_SITEMAP",
      severity: "medium",
      url: null,
      message: "No XML sitemap was found, which makes it harder for search engines to discover all your pages.",
      evidence: { errors: crawl.sitemap.errors },
    });
  }
  if (!crawl.robotsTxt.found) {
    add({
      code: "NO_ROBOTS",
      severity: "low",
      url: null,
      message: "No robots.txt file was found, so you have no control over which areas crawlers may visit.",
      evidence: {},
    });
  }
  if (crawl.robotsTxt.blocksAll) {
    add({
      code: "ROBOTS_BLOCKS_ALL",
      severity: "critical",
      url: null,
      message: "Your robots.txt blocks every crawler from your entire site, which keeps it out of search results.",
      evidence: { rule: "Disallow: /" },
    });
  }
  if (crawl.httpsRedirect === false || (start !== null && start.url.toLowerCase().startsWith("http:"))) {
    add({
      code: "NO_HTTPS",
      severity: "critical",
      url: start?.url ?? null,
      message: "Your site is not served securely over HTTPS, which hurts visitor trust and search rankings.",
      evidence: { httpsRedirect: crawl.httpsRedirect, startPageIsHttps: start?.isHttps ?? null },
    });
  }
  return findings;
}
