/**
 * Deterministic proposals: fixes that follow from a finding without any AI. Each draft says what
 * to change and why; its `build` turns the live value (read through the connector by
 * `proposeChanges`, never taken from the crawl) into the proposed value, or null when there is
 * nothing to propose any more (the problem is gone, or the fix can't be made safely).
 */
import * as cheerio from "cheerio";
import { AI_CRAWLERS } from "@/lib/crawl/robots";
import type { PageSnapshot } from "@/lib/crawl/types";
import { sanitizeLlmsTxt, sanitizeRobotsTxt } from "@/lib/connectors/sanitize";
import { normalizeValue } from "@/lib/connectors/values";
import { sitemapLines } from "@/lib/connectors/wordpress";
import { checkEditedValue } from "./items";
import type { ChangeTarget, ChangeType } from "./types";

/** A finding of the source run (audit `findings` row, or a daily readout key with no evidence). */
export interface SourceFinding {
  code: string;
  url: string | null;
  evidence: Record<string, unknown>;
}

export interface DraftSite {
  /** The site's root URL. */
  url: string;
  /**
   * robots.txt as served now (null = none) and the `Sitemap: <url>` lines a proposal must keep.
   * Without it no robots.txt item is made.
   */
  robots?: { served: string | null; sitemaps: string[] };
  /** The connector can change SEO title templates. */
  templates?: boolean;
  /** WordPress object type of TITLE_LENGTH pages (from `connector.resolve`). */
  objectTypes?: ReadonlyMap<string, "post" | "page" | "site" | null>;
}

export interface DraftSpec {
  type: ChangeType;
  /** Page URL to resolve, or the site root for whole-site types. */
  url: string;
  siteWide: boolean;
  /** Target fields known before the read (merged into the resolved target). */
  target: Partial<ChangeTarget>;
  reason: string;
  findingCode: string;
  /** The proposal for this live value; `target` adds fields learned from it. Null = no item. */
  build(current: string | null): { value: string; target?: Partial<ChangeTarget> } | null;
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const is2xx = (p: PageSnapshot) => p.status >= 200 && p.status <= 299;
/** `noindex`, or `none` (= noindex, nofollow), in the robots meta tag or header. */
const noindex = (p: PageSnapshot) => [p.robotsMeta, p.xRobotsTag].some((v) => /\b(noindex|none)\b/i.test(v ?? ""));
/** The page names another URL as its main version. */
const canonicalElsewhere = (p: PageSnapshot) => p.canonical !== null && p.canonical.trim() !== "" && trimSlash(p.canonical.trim()) !== trimSlash(p.url);
const isHtml = (p: PageSnapshot) => p.contentType === null || /html/i.test(p.contentType);

const MAX_LLMS_PAGES = 50;
/** `sanitizeLlmsTxt`'s limit. */
const LLMS_MAX_CHARS = 20_000;
/** Titles longer than this are what TITLE_LENGTH flags as too long (shorter ones are too short). */
const TITLE_TOO_LONG = 60;

function hasQuery(url: string): boolean {
  try {
    return new URL(url).search !== "";
  } catch {
    return true;
  }
}
const TEMPLATE_MIN_TITLES = 5;
/** Title separators SEO plugins use between the title and the site name. */
const SEPARATORS = "-|–—·•:»~/";
const SUFFIX = new RegExp(`^(.*\\S)\\s+([${SEPARATORS.replace(/[-\\/^\]]/g, "\\$&")}])\\s+(\\S.*)$`);

export function deterministicDrafts(findings: SourceFinding[], snapshots: PageSnapshot[], site: DraftSite): DraftSpec[] {
  const root = `${new URL(site.url).origin}/`;
  const byUrl = new Map(snapshots.map((p) => [trimSlash(p.url), p]));
  const specs: DraftSpec[] = [];
  const once = new Set<string>();
  const first = (code: string) => {
    if (once.has(code)) return false;
    once.add(code);
    return true;
  };

  for (const f of findings) {
    switch (f.code) {
      case "BROKEN_INTERNAL_LINK":
        if (f.url) specs.push(...brokenLinkDrafts(f, byUrl));
        break;
      case "MISSING_CANONICAL":
        // A query variant (?replytocom=…) must never call itself the main version.
        if (f.url && !hasQuery(f.url)) specs.push(canonicalDraft(f.url));
        break;
      case "NOINDEX_HOME":
        if (f.url) specs.push(noindexHomeDraft(f.url));
        break;
      case "AI_CRAWLERS_BLOCKED":
        if (site.robots && first(f.code)) specs.push(aiCrawlersDraft(root, site.robots));
        break;
      case "NO_ROBOTS":
        if (site.robots && first(f.code)) specs.push(noRobotsDraft(root, site.robots));
        break;
      case "NO_LLMS_TXT":
        if (first(f.code)) {
          const spec = llmsDraft(root, snapshots);
          if (spec) specs.push(spec);
        }
        break;
      // NOINDEX_PAGE and ROBOTS_BLOCKS_ALL: whether they are deliberate is the owner's call.
    }
  }
  if (site.templates && site.objectTypes) {
    specs.push(...templateDrafts(findings, byUrl, siteName(root, findHome(root, snapshots)), root, site.objectTypes));
  }
  return specs;
}

// ------------------------------------------------------------------ page-level

function brokenLinkDrafts(f: SourceFinding, byUrl: Map<string, PageSnapshot>): DraftSpec[] {
  const page = byUrl.get(trimSlash(f.url!));
  let links = evidenceLinks(f.evidence);
  if (links === null) {
    // Daily readouts keep only `code|url`: work the broken links out from the snapshots.
    links = [...new Set((page?.internalLinks ?? []).map(trimSlash))]
      .map((href) => ({ href, status: byUrl.get(href)?.status ?? 0 }))
      .filter((l) => l.status >= 400);
  }
  return links.map(({ href, status }) => {
    // The link as the crawl saw it on this page (trailing slash and all), so it matches the content.
    const linkHref = page?.internalLinks.find((l) => trimSlash(l) === trimSlash(href)) ?? href;
    return {
      type: "broken_link_fix",
      url: f.url!,
      siteWide: false,
      target: { linkHref },
      reason: `Links to ${href}, which returns ${status}.`,
      findingCode: f.code,
      build(current) {
        if (current === null) return null;
        const text = collapse(cheerio.load(current, null, false).root().text());
        return text === "" ? null : { value: text, target: { anchorText: text } };
      },
    };
  });
}

function evidenceLinks(evidence: Record<string, unknown>): { href: string; status: number }[] | null {
  const links = evidence.links;
  if (!Array.isArray(links)) return null;
  return links.flatMap((l: unknown) => {
    const { href, status } = (l ?? {}) as { href?: unknown; status?: unknown };
    return typeof href === "string" && typeof status === "number" ? [{ href, status }] : [];
  });
}

function canonicalDraft(url: string): DraftSpec {
  return {
    type: "canonical",
    url,
    siteWide: false,
    target: {},
    reason: "Tells Google this is the main version of the page.",
    findingCode: "MISSING_CANONICAL",
    build(current) {
      // A canonical set since the crawl (maybe pointing elsewhere on purpose) is left alone.
      if (current !== null) return null;
      const clean = checkEditedValue("canonical", url);
      return clean.ok ? { value: clean.value } : null;
    },
  };
}

function noindexHomeDraft(url: string): DraftSpec {
  return {
    type: "noindex",
    url,
    siteWide: false,
    target: {},
    reason: "Your home page is hidden from Google.",
    findingCode: "NOINDEX_HOME",
    build: (current) => (normalizeValue("noindex", current) === "index" ? null : { value: "index" }),
  };
}

// ------------------------------------------------------------------ robots.txt

const AI_AGENTS = new Set(AI_CRAWLERS.map((a) => a.toLowerCase()));
const DIRECTIVE = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i;

/**
 * robots.txt without the `Disallow: /` groups of the AI crawlers. A group shared with other
 * agents keeps its rules for them and only loses the AI agents' `User-agent` lines. Everything
 * else (other groups, comments, Sitemap lines) stays as written.
 */
export function robotsWithoutAiBlocks(text: string): string {
  return stripAiBlocks(text).text;
}

function stripAiBlocks(text: string): { text: string; removed: number } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const directive = (i: number) => DIRECTIVE.exec(lines[i].replace(/#.*$/, ""));
  const groups: { agents: number[]; rules: number[] }[] = [];
  let group: { agents: number[]; rules: number[] } | null = null;
  lines.forEach((_, i) => {
    const field = directive(i)?.[1].toLowerCase();
    if (field === "user-agent") {
      if (!group || group.rules.length > 0) groups.push((group = { agents: [], rules: [] }));
      group.agents.push(i);
    } else if (field === "allow" || field === "disallow" || field === "crawl-delay") {
      group?.rules.push(i);
    }
  });
  const drop = new Set<number>();
  for (const g of groups) {
    const blocksAll = g.rules.some((i) => directive(i)![1].toLowerCase() === "disallow" && directive(i)![2] === "/");
    if (!blocksAll) continue;
    const ai = g.agents.filter((i) => AI_AGENTS.has(directive(i)![2].toLowerCase()));
    if (ai.length === 0) continue;
    for (const i of ai.length === g.agents.length ? [...g.agents, ...g.rules] : ai) drop.add(i);
  }
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (drop.has(i)) return;
    // Removing a group leaves its blank separators behind: keep one at most.
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1].trim() === "")) return;
    out.push(line);
  });
  return { text: out.join("\n").trim(), removed: drop.size };
}

/** Appends the Sitemap lines the text doesn't have yet. */
function withSitemaps(text: string, sitemaps: string[]): string {
  const have = new Set(sitemapLines(text).map((l) => l.toLowerCase()));
  const missing = sitemaps.filter((l) => !have.has(l.toLowerCase()));
  return missing.length === 0 ? text : `${text}\n\n${missing.join("\n")}`;
}

/** The text if the robots sanitizer keeps it whole (a lossy proposal is never made). */
function safeRobots(text: string): string | null {
  const clean = sanitizeRobotsTxt(text);
  return clean !== null && normalizeValue("robots_txt", clean) === normalizeValue("robots_txt", text) ? clean : null;
}

const ALLOW_ALL = "User-agent: *\nAllow: /";

function aiCrawlersDraft(root: string, robots: NonNullable<DraftSite["robots"]>): DraftSpec {
  return {
    type: "robots_txt",
    url: root,
    siteWide: true,
    target: {},
    reason: "Your robots.txt blocks AI assistants from reading your site.",
    findingCode: "AI_CRAWLERS_BLOCKED",
    build(current) {
      // WordPress: no stored text means WordPress or an SEO plugin builds it; HUI's text replaces that.
      const base = current ?? robots.served;
      if (base === null) return null;
      const stripped = stripAiBlocks(base);
      if (stripped.removed === 0) return null;
      const hasRules = /^\s*(user-agent|allow|disallow)\s*:/im.test(stripped.text);
      const value = safeRobots(withSitemaps(hasRules ? stripped.text : `${ALLOW_ALL}\n\n${stripped.text}`.trim(), robots.sitemaps));
      return value === null ? null : { value };
    },
  };
}

function noRobotsDraft(root: string, robots: NonNullable<DraftSite["robots"]>): DraftSpec {
  return {
    type: "robots_txt",
    url: root,
    siteWide: true,
    target: {},
    reason: "Your site has no robots.txt. This one lets every search engine in and points them to your sitemap.",
    findingCode: "NO_ROBOTS",
    build(current) {
      // One appeared since the crawl: leave it.
      if (current !== null || robots.served !== null) return null;
      const value = safeRobots(withSitemaps(ALLOW_ALL, robots.sitemaps));
      return value === null ? null : { value };
    },
  };
}

// ------------------------------------------------------------------ llms.txt

function findHome(root: string, snapshots: PageSnapshot[]): PageSnapshot | null {
  const want = trimSlash(root);
  return snapshots.find((p) => trimSlash(p.url) === want || p.redirectChain.some((u) => trimSlash(u) === want)) ?? null;
}

/** One line of markdown text: no tags, brackets or line breaks. */
const mdText = (s: string) => collapse(s.replace(/[<>]/g, "").replace(/\[/g, "(").replace(/\]/g, ")"));

/** A URL safe inside a markdown link target: parentheses and whitespace percent-encoded. */
const mdUrl = (url: string) => url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, (c) => encodeURIComponent(c));

/** The site's name: WebSite/Organization JSON-LD on the home page, else the home page title, else the host. */
function siteName(root: string, home: PageSnapshot | null): string {
  for (const block of home?.jsonLd ?? []) {
    const items = Array.isArray(block.parsed) ? block.parsed : [block.parsed];
    const graph = items.flatMap((x) => (x && typeof x === "object" && Array.isArray((x as { "@graph"?: unknown })["@graph"]) ? (x as { "@graph": unknown[] })["@graph"] : [x]));
    for (const node of graph) {
      if (!node || typeof node !== "object") continue;
      const { "@type": type, name } = node as { "@type"?: unknown; name?: unknown };
      const types = Array.isArray(type) ? type : [type];
      if (typeof name === "string" && name.trim() && types.some((t) => t === "WebSite" || t === "Organization")) return mdText(name);
    }
  }
  const title = home?.title ? mdText(home.title) : "";
  return title || new URL(root).hostname;
}

function llmsDraft(root: string, snapshots: PageSnapshot[]): DraftSpec | null {
  const home = findHome(root, snapshots);
  const pages = snapshots
    .filter((p) => is2xx(p) && isHtml(p) && !noindex(p) && !canonicalElsewhere(p))
    .sort((a, b) => (a === home ? -1 : b === home ? 1 : a.url.localeCompare(b.url)))
    .slice(0, MAX_LLMS_PAGES);
  const lines = [`# ${siteName(root, home)}`, ""];
  const homeDesc = home?.metaDescription ? mdText(home.metaDescription) : "";
  if (homeDesc) lines.push(`> ${homeDesc}`, "");
  lines.push("## Pages", "");
  let length = lines.join("\n").length;
  for (const p of pages) {
    const title = (p.title && mdText(p.title)) || p.url;
    const desc = p.metaDescription ? mdText(p.metaDescription) : "";
    const line = `- [${title}](${mdUrl(p.url)})${desc ? `: ${desc}` : ""}`;
    // Stop before the file gets too long, rather than losing the whole file.
    if (length + 1 + line.length > LLMS_MAX_CHARS) break;
    lines.push(line);
    length += 1 + line.length;
  }
  const text = sanitizeLlmsTxt(lines.join("\n"));
  if (text === null) return null;
  return {
    type: "llms_txt",
    url: root,
    siteWide: true,
    target: {},
    reason: "Gives AI assistants a short guide to your site and its main pages.",
    findingCode: "NO_LLMS_TXT",
    // Never replaces an llms.txt that exists now.
    build: (current) => (current !== null && current.trim() !== "" ? null : { value: text }),
  };
}

// ------------------------------------------------------------------ title templates

const SITENAME = "(?:%%sitename%%|%sitename%)";
const SEP_TOKEN = `(?:%%sep%%|%sep%|[${SEPARATORS.replace(/[-\\/^\]]/g, "\\$&")}])`;

/** An SEO plugin title template without its site-name part (and the separator next to it); null if it has none. */
export function templateWithoutSiteName(template: string): string | null {
  if (!new RegExp(SITENAME, "i").test(template)) return null;
  const out = template
    .replace(new RegExp(`\\s*${SEP_TOKEN}?\\s*${SITENAME}`, "gi"), "")
    // A leading site name leaves its separator at the start.
    .replace(new RegExp(`^\\s*${SEP_TOKEN}\\s*`, "i"), "")
    .replace(/\s+/g, " ")
    .trim();
  return out === "" ? null : out;
}

function templateDrafts(
  findings: SourceFinding[],
  byUrl: Map<string, PageSnapshot>,
  name: string,
  root: string,
  objectTypes: NonNullable<DraftSite["objectTypes"]>,
): DraftSpec[] {
  const wantName = collapse(name).toLowerCase();
  const groups = new Map<string, { kind: "post" | "page"; suffix: string; count: number }>();
  for (const f of findings) {
    if (f.code !== "TITLE_LENGTH" || !f.url) continue;
    // Daily findings carry no evidence: the page's snapshot has the title.
    const raw = typeof f.evidence.title === "string" ? f.evidence.title : byUrl.get(trimSlash(f.url))?.title;
    if (typeof raw !== "string") continue;
    const title = raw.trim();
    // Only titles that are too long: removing the site name can't help a title that is too short.
    if (title.length <= TITLE_TOO_LONG) continue;
    const kind = objectTypes.get(f.url);
    if (kind !== "post" && kind !== "page") continue;
    const m = SUFFIX.exec(title);
    // The shared ending must be the site's own name, the part the template adds.
    if (!m || collapse(m[3]).toLowerCase() !== wantName) continue;
    const suffix = `${m[2]} ${m[3]}`;
    const key = `${kind}\n${suffix}`;
    const g = groups.get(key) ?? { kind, suffix, count: 0 };
    g.count++;
    groups.set(key, g);
  }
  const specs: DraftSpec[] = [];
  for (const kind of ["post", "page"] as const) {
    const best = [...groups.values()].filter((g) => g.kind === kind && g.count >= TEMPLATE_MIN_TITLES).sort((a, b) => b.count - a.count)[0];
    if (!best) continue;
    specs.push({
      type: "seo_template",
      url: root,
      siteWide: true,
      target: { templateKey: kind },
      reason: `${best.count} ${kind} titles end with "${best.suffix}", which makes them too long for search results.`,
      findingCode: "TITLE_LENGTH",
      build(current) {
        if (current === null) return null;
        const without = templateWithoutSiteName(current);
        if (without === null) return null;
        const clean = checkEditedValue("seo_template", without);
        return clean.ok ? { value: clean.value } : null;
      },
    });
  }
  return specs;
}
