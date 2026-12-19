/**
 * AI proposals on the account owner's own key (Task 11). `createAiProposer` implements the
 * `AiProposer` hook of `proposeChanges`: it drafts SEO changes from a run's findings and page
 * snapshots, and `proposeChanges` re-reads each draft's live value, decides its mode and stores it.
 *
 * - Runs only when the owner has a key (`ai_credentials`) and, with a monthly cap set,
 *   `monthlyTokensCommitted + estimateProposalTokens(ctx) <= monthlyTokenCap` (committed = used this month
 *   plus other in-flight paid runs' unspent budgets). HUI's own key is never used.
 * - Every call goes through `runAiStep` against the run's token budget; the first call the
 *   budget can't cover stops the run (`budget_hit`) and keeps the drafts made so far.
 * - It never writes again for a target+type that already has an item the owner is deciding on,
 *   decided, or that HUI changed (`SETTLED_STATUSES`: everything but `failed` and `stale`): a
 *   rejected title isn't reworded and sent back, an applied section isn't rewritten again. When
 *   nothing else is left, it makes no AI call at all (`nothing_to_do`).
 * - AI output is untrusted: every value passes its Task 4 sanitizer and its length limits; a
 *   value the sanitizer would change is dropped, never stored cleaned-up. One bad value drops
 *   only itself. A page field that repeats HUI's own notes, gives a price or stock, or
 *   praises what the page doesn't is dropped too (`unfitForPage`).
 * - Logs carry error names only: never prompts, page text, keys or search queries.
 */
import type { generateText, LanguageModel } from "ai";
import * as cheerio from "cheerio";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { getActiveKey, monthlyTokensCommitted } from "@/lib/ai/credentials";
import { dbStepRecorder, fixedErrorRecorder, runAiStep, type StepRecorder } from "@/lib/ai/run-ai-step";
import { estimateTokens } from "@/lib/ai/tokens";
import { escapeHtml } from "@/lib/connectors/content";
import { linkedForm } from "@/lib/connectors/html-fields";
import { sanitizePlainText } from "@/lib/connectors/sanitize";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import { normalizeValue, robotsHides } from "@/lib/connectors/values";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { auditReports, gscWindows, runs } from "@/lib/db/schema";
import * as P from "./ai-prompts";
import { checkEditedValue, loadSettledTargets, NOTHING_SETTLED, type SettledTargets } from "./items";
import type { AiDraft, AiOutcome, AiProposer, ProposalContext } from "./propose";
import { siteTarget, type ChangeTarget, type ChangeType } from "./types";

/** Per-run caps. */
export const PROPOSAL_CAPS = {
  pageFixPages: 10,
  imagesPerPage: 10,
  sectionPages: 2,
  /** THIN_CONTENT pages looked at, and sections read per page, to find a section to rewrite. */
  sectionPagesExamined: 6,
  sectionReads: 4,
  faqPages: 2,
  faqQueries: 10,
  internalLinks: 5,
  linkTargets: 5,
  linkSources: 8,
  schemaPages: 5,
  redirects: 5,
  redirectCandidates: 50,
  slugs: 3,
  termPosts: 5,
  termLookups: 20,
} as const;

const SLUG_MAX = 75;
const TAGLINE_MAX = 70;
const SUMMARY_WORDS = 80;
const WP_DEFAULT_TAGLINE = "Just another WordPress site";
const LOSSY_SECTION = /<(img|table|figure)\b/i;
const RATING_KEYS = new Set(["aggregateRating", "review", "reviews", "reviewRating", "ratingValue", "ratingCount", "reviewCount", "bestRating", "worstRating"]);
const PRICE_KEYS = new Set(["price", "lowPrice", "highPrice"]);

export interface AiProposerOptions {
  accountId: string;
  /** The proposal run: steps and token use are recorded on it. */
  runId: string;
  budget: TokenBudget;
  /** The owner's default model; null when no key could be loaded (no AI calls, `no_key`). */
  model: LanguageModel | null;
  /** The owner's writer model (section rewrites, FAQ and summary); defaults to `model`. */
  writerModel?: LanguageModel | null;
  /** Injectable for tests. */
  generate?: typeof generateText;
  recorder?: StepRecorder;
  now?: () => Date;
}

// ------------------------------------------------------------------ helpers

const trimSlash = (u: string) => u.replace(/\/+$/, "");
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const termKey = (s: string) => collapse(s).toLowerCase();
const is2xx = (p: PageSnapshot) => p.status >= 200 && p.status <= 299;
const isHtml = (p: PageSnapshot) => p.contentType === null || /html/i.test(p.contentType);
const noindex = (p: PageSnapshot) => [p.robotsMeta, p.xRobotsTag].some(robotsHides);
const canonicalElsewhere = (p: PageSnapshot) => p.canonical !== null && p.canonical.trim() !== "" && trimSlash(p.canonical.trim()) !== trimSlash(p.url);
/** Live HTML pages whose URL fits a prompt unclipped (the model echoes URLs back). */
const live = (p: PageSnapshot) => is2xx(p) && isHtml(p) && !noindex(p) && estimateTokens(p.url) <= P.URL_MAX_TOKENS;
const logName = (what: string, err: unknown) => console.warn(what, err instanceof Error ? err.name : "unknown");

function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** The last path segment, decoded. */
function slugOf(url: string): string | null {
  const parts = (pathOf(url) ?? "").split("/").filter((s) => s !== "");
  const last = parts.at(-1);
  if (!last) return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** A plain-text value its sanitizer leaves as it is, within [min, max] characters; else null. */
function plainValue(type: ChangeType, value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  const check = checkEditedValue(type, value);
  if (!check.ok || normalizeValue(type, check.value) !== normalizeValue(type, value)) return null;
  return check.value.length >= min && check.value.length <= max ? check.value : null;
}

const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** Wording about the SEO fix itself (HUI's notes, or a model's version of them), as `words` writes it. */
const FIX_TALK =
  / (?:meta descriptions?|seo titles?|alt texts?|search engines?|search results?|none yet|\d+ characters|(?:this|the) (?:page|post|image) has no|no excerpt|(?:use|uses) the same (?:title|description))(?= )/g;

/** Stock and sale wording, as `words` writes it: true when written, wrong soon after. */
const GOES_OUT_OF_DATE =
  / (?:sold out|(?:in|out of|back in|low|limited) stock|(?:currently|now) (?:un)?available|(?:only|just) \d+ left|on sale|\d+ off|\d+ (?:dollars|euros))(?= )/g;

/** Praise and quality claims, as `words` writes them. */
const PRAISE =
  / (?:premium|luxury|luxurious|(?:high|top|highest|best|superior|exceptional|finest) quality|high performance|for performance|performance and style|best|finest|perfect|perfectly|ultimate|superior|exceptional|outstanding|amazing|awesome|incredible|stunning|exquisite|unmatched|unparalleled|unbeatable|world class|top notch|top rated|must have|award winning|state of the art|cutting edge|(?:industry|market) leading|guaranteed)(?= )/g;

/** `value` (as `words` writes it) has wording from the list that none of `own` has. */
function addsWording(value: string, list: RegExp, own: (string | null | undefined)[]): boolean {
  const said = own.map((s) => words(s ?? "")).join("|");
  return [...value.matchAll(list)].some((m) => !said.includes(`${m[0]} `));
}

/**
 * A page field HUI never writes to a site:
 * - it is about the fix, not the page: the note shown to the owner, or SEO wording the page doesn't use;
 * - it gives a price, sale or stock (they change, the field doesn't), unless that is in the page's own name;
 * - it praises the page in words the page doesn't use.
 */
function unfitForPage(value: string, page: PageSnapshot, reason: string): boolean {
  const v = words(value);
  if (v.includes(words(reason))) return true;
  const name = [page.title, ...page.h1];
  const text = [...name, ...page.h2, ...page.h3, page.textSample];
  const named = name.flatMap((s) => pricedAmounts(s ?? ""));
  return (
    addsWording(v, FIX_TALK, text) ||
    addsWording(v, GOES_OUT_OF_DATE, name) ||
    pricedAmounts(value).some((n) => !named.includes(n)) ||
    addsWording(v, PRAISE, [...text, page.metaDescription])
  );
}

/** Plain text (a link phrase, an FAQ line, a summary) the sanitizer leaves as it is, within [min, max] characters. */
function plainText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  const clean = sanitizePlainText(value, Number.MAX_SAFE_INTEGER);
  if (clean === null || clean !== collapse(value)) return null;
  return clean.length >= min && clean.length <= max ? clean : null;
}

/** Any other type's value, if its sanitizer leaves it as it is. */
function cleanValue(type: ChangeType, value: string): string | null {
  const check = checkEditedValue(type, value);
  if (!check.ok || normalizeValue(type, check.value) !== normalizeValue(type, value)) return null;
  return check.value;
}

/** How often `phrase` occurs as whole words in `text`. */
function occurrences(text: string, phrase: string): number {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...collapse(text).matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "gu"))].length;
}

/** Every `@type` in a JSON-LD value (including `@graph` nodes). */
function jsonLdTypes(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => jsonLdTypes(x, out));
  else if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const t = obj["@type"];
    for (const x of Array.isArray(t) ? t : [t]) if (typeof x === "string") out.add(x);
    if (Array.isArray(obj["@graph"])) jsonLdTypes(obj["@graph"], out);
  }
  return out;
}

function hasKey(v: unknown, keys: Set<string>): boolean {
  if (Array.isArray(v)) return v.some((x) => hasKey(x, keys));
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => keys.has(k) || hasKey(x, keys));
  return false;
}

const CURRENCY = /[$€£¥₹₩₽¢]|\b(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF|CNY|INR|SEK|NOK|DKK|PLN|MXN|BRL|ZAR|SGD|HKD)\b/;

/** A number as written on a page or in JSON-LD: `10`, `10.00`, `10,00`, `1,299.99`, `1.299,99`. */
function parseAmount(token: string): number | null {
  const t = token.trim();
  if (!/^\d+(?:[.,]\d+)*$/.test(t)) return null;
  const sep = Math.max(t.lastIndexOf("."), t.lastIndexOf(","));
  const n =
    sep !== -1 && t.length - sep - 1 <= 2
      ? Number(`${t.slice(0, sep).replace(/[.,]/g, "")}.${t.slice(sep + 1)}`)
      : Number(t.replace(/[.,]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Amounts in the text that have a currency symbol or ISO code right next to them. */
function pricedAmounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(?<![\d.,])\d+(?:[.,]\d+)*(?!\d)/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const near = `${text.slice(Math.max(0, start - 4), start)} ${text.slice(end, end + 5)}`;
    const n = parseAmount(m[0]);
    if (n !== null && CURRENCY.test(near)) out.push(n);
  }
  return out;
}

/** Every price in the JSON-LD is a non-zero amount shown with a currency on the page (number boundaries, not substrings). */
function pricesOnPage(v: unknown, text: string, amounts = pricedAmounts(text)): boolean {
  if (Array.isArray(v)) return v.every((x) => pricesOnPage(x, text, amounts));
  if (v && typeof v === "object") {
    return Object.entries(v).every(([k, x]) => {
      if (!PRICE_KEYS.has(k)) return pricesOnPage(x, text, amounts);
      if (typeof x !== "string" && typeof x !== "number") return false;
      const n = parseAmount(String(x));
      return n !== null && n > 0 && amounts.some((a) => Math.abs(a - n) < 0.005);
    });
  }
  return true;
}

const bareHost = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/** The `href`s of the links in some HTML. */
function hrefsIn(html: string): string[] {
  const $ = cheerio.load(html, null, false);
  return $("a[href]")
    .toArray()
    .map((el) => ($(el).attr("href") ?? "").trim());
}

/**
 * Every link in AI-written HTML points to this site (a `/` path, or the site's host with or
 * without `www.`) or to an address the page already links to. Anything else (an injected
 * off-site link) drops the draft.
 */
function offSiteLinksKnown(html: string, siteUrl: string, known: string[]): boolean {
  const host = bareHost(new URL(siteUrl).hostname);
  const knownSet = new Set(known.map((k) => trimSlash(k.trim())));
  return hrefsIn(html).every((href) => {
    if (/^\/(?![/\\])/.test(href)) return true;
    try {
      const u = new URL(href);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.username === "" && u.password === "" && bareHost(u.hostname) === host) return true;
    } catch {
      return false;
    }
    return knownSet.has(trimSlash(href));
  });
}

// ------------------------------------------------------------------ planning (pure)

/** `reason` is shown to the owner and never sent to the model; `note` is what the model is told. */
interface FieldFix {
  code: string;
  reason: string;
  note: string;
}

interface PageFixPlan {
  page: PageSnapshot;
  title?: FieldFix;
  desc?: FieldFix;
  alts: string[];
}

interface Plan {
  pageFixes: PageFixPlan[];
  sections: PageSnapshot[];
  links: { targets: PageSnapshot[]; sources: PageSnapshot[]; inbound: Map<string, number> } | null;
  schema: { page: PageSnapshot; code: string }[];
  redirects: { broken: PageSnapshot[]; candidates: PageSnapshot[] } | null;
  slugs: { page: PageSnapshot; slug: string }[];
  terms: PageSnapshot[];
  tagline: PageSnapshot | null;
}

type PlanContext = Pick<ProposalContext, "findings" | "snapshots"> & {
  siteUrl?: string;
  connector?: Pick<ProposalContext["connector"], "platform" | "supports" | "categories">;
  /** Target+type pairs that already have an item (`loadSettledTargets`); left out of the plan and the estimate. */
  settled?: SettledTargets;
};

const NO_ALT = "This image has no alt text.";
const NO_EXCERPT = "This post has no excerpt.";
const TITLE_REASON: Record<string, (e: Record<string, unknown>) => string> = {
  MISSING_TITLE: () => "This page has no title.",
  TITLE_LENGTH: (e) => `This title is ${typeof e.length === "number" ? `${e.length} characters` : "too short or too long"}; 30 to 60 characters shows in full in search results.`,
  DUPLICATE_TITLE: () => "Other pages use the same title, so search engines can't tell them apart.",
};
const DESC_REASON: Record<string, (e: Record<string, unknown>) => string> = {
  MISSING_META_DESC: () => "This page has no meta description, so search engines pick their own snippet.",
  META_DESC_LENGTH: (e) => `This description is ${typeof e.length === "number" ? `${e.length} characters` : "too short or too long"}; 70 to 160 characters shows in full in search results.`,
  DUPLICATE_META_DESC: () => "Other pages use the same meta description.",
};

/** What the model is told about the current value: a few words, too short to pass as a value. */
function noteFor(code: string, e: Record<string, unknown>): string {
  if (code.startsWith("MISSING_")) return "none yet";
  if (code.startsWith("DUPLICATE_")) return "must be unique to this page";
  return typeof e.length === "number" ? `now ${e.length} characters` : "now the wrong length";
}

function findHome(siteUrl: string | undefined, pages: PageSnapshot[]): PageSnapshot | null {
  const root = siteUrl ? trimSlash(`${new URL(siteUrl).origin}/`) : null;
  const isRoot = (u: string) => (root ? trimSlash(u) === root : (pathOf(u) ?? "") === "/");
  return pages.find((p) => isRoot(p.url) || p.redirectChain.some(isRoot)) ?? null;
}

/** Types only a WordPress site has the concept for: never proposed to a Shopify site. */
const WORDPRESS_ONLY: ChangeType[] = ["post_terms", "site_tagline", "seo_template", "excerpt"];

/** Whether a writing connector can change this type here (the platform's own scope; WordPress-only types stay off Shopify). */
const supportsType = (connector: Pick<Connector, "platform" | "supports">, type: ChangeType, target?: ChangeTarget) =>
  connector.platform !== "manual" && !(connector.platform === "shopify" && WORDPRESS_ONLY.includes(type)) && connector.supports(type, target);

/** A writing connector that can change this type (always true when no connector is given: an upper bound). */
const canDo = (ctx: PlanContext, type: ChangeType) => !ctx.connector || supportsType(ctx.connector, type);

function plan(ctx: PlanContext): Plan {
  const settled = ctx.settled ?? NOTHING_SETTLED;
  const byUrl = new Map(ctx.snapshots.map((p) => [trimSlash(p.url), p]));
  const ok = ctx.snapshots.filter(live);
  const home = findHome(ctx.siteUrl, ok);
  const page = (url: string | null) => (url ? byUrl.get(trimSlash(url)) : undefined);

  // Page fixes: title, description and alt findings, grouped by page.
  const fixes = new Map<string, PageFixPlan>();
  for (const f of ctx.findings) {
    const kind = TITLE_REASON[f.code] ? "title" : DESC_REASON[f.code] ? "desc" : f.code === "MISSING_ALT" ? "alt" : null;
    if (!kind) continue;
    const listed = Array.isArray(f.evidence.urls) ? f.evidence.urls.filter((u): u is string => typeof u === "string") : [];
    const urls = f.code.startsWith("DUPLICATE_") && listed.length > 0 ? listed : f.url ? [f.url] : [];
    for (const url of urls) {
      const p = page(url);
      if (!p || !live(p)) continue;
      if (kind === "title" && settled.url("seo_title", p.url)) continue;
      if (kind === "desc" && settled.url("meta_description", p.url)) continue;
      let usable: string[] = [];
      if (kind === "alt") {
        const srcs = Array.isArray(f.evidence.srcs) ? f.evidence.srcs.filter((s): s is string => typeof s === "string") : p.images.filter((i) => i.alt === null).map((i) => i.src);
        // data: URIs and very long addresses are never sent (the model must echo the src exactly).
        const sendable = srcs.filter((s) => !/^\s*data:/i.test(s) && estimateTokens(s) <= P.SRC_MAX_TOKENS);
        usable = sendable.filter((s) => !settled.url("image_alt", p.url, s));
        // Every image already has an item: nothing to ask for this page.
        if (sendable.length > 0 && usable.length === 0) continue;
      }
      const key = trimSlash(p.url);
      let fix = fixes.get(key);
      if (!fix) {
        if (fixes.size >= PROPOSAL_CAPS.pageFixPages) continue;
        fix = { page: p, alts: [] };
        fixes.set(key, fix);
      }
      if (kind === "title") fix.title ??= { code: f.code, reason: TITLE_REASON[f.code](f.evidence), note: noteFor(f.code, f.evidence) };
      else if (kind === "desc") fix.desc ??= { code: f.code, reason: DESC_REASON[f.code](f.evidence), note: noteFor(f.code, f.evidence) };
      else fix.alts = [...new Set([...fix.alts, ...usable])].slice(0, PROPOSAL_CAPS.imagesPerPage);
    }
  }

  const sections = [
    ...new Set(
      ctx.findings
        .filter((f) => f.code === "THIN_CONTENT")
        .map((f) => page(f.url))
        // One rewrite per page: a page with a section item (whatever section) isn't rewritten again.
        .filter((p): p is PageSnapshot => !!p && live(p) && p.h2.length + p.h3.length > 0 && !settled.url("content_edit", p.url)),
    ),
  ].slice(0, PROPOSAL_CAPS.sectionPagesExamined);

  // Internal links: pages with at most one inbound link from another crawled page.
  const inbound = new Map<string, number>();
  for (const p of ok) {
    for (const l of new Set(p.internalLinks.map(trimSlash))) if (l !== trimSlash(p.url)) inbound.set(l, (inbound.get(l) ?? 0) + 1);
  }
  const onSite = (p: PageSnapshot) => !ctx.siteUrl || sameOrigin(p.url, ctx.siteUrl);
  const targets = ok.filter((p) => p !== home && onSite(p) && !canonicalElsewhere(p) && (inbound.get(trimSlash(p.url)) ?? 0) <= 1 && !settled.url("internal_link", p.url, p.url)).slice(0, PROPOSAL_CAPS.linkTargets);
  const sources = ok
    .filter(onSite)
    .map((p, i) => ({ p, i }))
    .sort((a, b) => b.p.wordCount - a.p.wordCount || a.i - b.i)
    .map((x) => x.p)
    .slice(0, PROPOSAL_CAPS.linkSources);
  const links = targets.length > 0 && sources.some((s) => targets.some((t) => t !== s)) ? { targets, sources, inbound } : null;

  // Schema: pages with unreadable JSON-LD, then (no structured data anywhere) the main pages.
  const schemaPages: { page: PageSnapshot; code: string }[] = [];
  const addSchema = (p: PageSnapshot | undefined, code: string) => {
    if (p && live(p) && !settled.url("schema_jsonld", p.url) && !schemaPages.some((s) => s.page === p) && schemaPages.length < PROPOSAL_CAPS.schemaPages) schemaPages.push({ page: p, code });
  };
  for (const f of ctx.findings) if (f.code === "INVALID_JSON_LD") addSchema(page(f.url), f.code);
  if (ctx.findings.some((f) => f.code === "NO_STRUCTURED_DATA")) {
    const ranked = ok
      .map((p, i) => ({ p, i, c: inbound.get(trimSlash(p.url)) ?? 0 }))
      .sort((a, b) => (a.p === home ? -1 : b.p === home ? 1 : b.c - a.c || a.i - b.i))
      .map((x) => x.p);
    for (const p of ranked) addSchema(p, "NO_STRUCTURED_DATA");
  }

  // Redirects: 404/410 addresses other pages still link to.
  const linked = new Set(ok.flatMap((p) => p.internalLinks.map(trimSlash).filter((l) => l !== trimSlash(p.url))));
  const broken: PageSnapshot[] = [];
  for (const f of ctx.findings) {
    if (f.code !== "BROKEN_PAGE" || broken.length >= PROPOSAL_CAPS.redirects) continue;
    const p = page(f.url);
    const status = typeof f.evidence.status === "number" ? f.evidence.status : p?.status;
    if (!p || (status !== 404 && status !== 410) || !linked.has(trimSlash(p.url)) || broken.includes(p) || estimateTokens(p.url) > P.URL_MAX_TOKENS) continue;
    if (ctx.siteUrl && !sameOrigin(p.url, ctx.siteUrl)) continue;
    const path = pathOf(p.url);
    if (!path || path === "/" || new URL(p.url).search !== "") continue;
    if (settled.url("redirect", p.url, path)) continue;
    broken.push(p);
  }
  const candidates = ok.filter((p) => onSite(p) && p.url.length <= 200 && !canonicalElsewhere(p) && new URL(p.url).search === "").slice(0, PROPOSAL_CAPS.redirectCandidates);
  // Only where HUI can add the redirect itself: elsewhere the draft could never be stored (a redirect can't be read from a page).
  const redirects = canDo(ctx, "redirect") && broken.length > 0 && candidates.length > 0 ? { broken, candidates } : null;

  const slugs = canDo(ctx, "slug_change")
    ? ok
        .filter((p) => p !== home && !settled.url("slug_change", p.url))
        .flatMap((p) => {
          const slug = slugOf(p.url);
          return slug && (slug.length > SLUG_MAX || /^\d+$/.test(slug)) ? [{ page: p, slug }] : [];
        })
    : [];

  const terms = canDo(ctx, "post_terms") && (!ctx.connector || ctx.connector.categories) ? ok.filter((p) => p !== home && !settled.url("post_terms", p.url)).slice(0, PROPOSAL_CAPS.termLookups) : [];
  const tagline = canDo(ctx, "site_tagline") && !settled.any("site_tagline") ? (home ?? ok[0] ?? null) : null;

  return { pageFixes: [...fixes.values()], sections, links, schema: schemaPages, redirects, slugs, terms, tagline };
}

// ------------------------------------------------------------------ estimate (Ruling P4)

/** Upper bound on one call's step estimate (`estimateCallTokens` of the clipped prompt), split into prompt and output. */
const callTokens = (s: P.Source) => ({ input: estimateTokens(P.SYSTEMS[s]) + P.PROMPT_MAX[s], output: P.OUTPUT_TOKENS[s] });

/** Both the FAQ and the summary of this page already have an item: no call for it. */
const faqSettled = (settled: SettledTargets, url: string) => settled.url("faq_section", url) && settled.url("summary_block", url);

/** `estimateProposalTokens`, split into prompt (input) and output tokens, for pricing. */
export function estimateProposalTokenSplit(ctx: PlanContext, opts: { faqPages?: number } = {}): { input: number; output: number } {
  const p = plan(ctx);
  const settled = ctx.settled ?? NOTHING_SETTLED;
  const faq = Math.min(PROPOSAL_CAPS.faqPages, opts.faqPages ?? ctx.snapshots.filter((s) => live(s) && !faqSettled(settled, s.url)).length);
  const calls: [P.Source, number][] = [
    ["pageFix", p.pageFixes.length],
    ["section", Math.min(PROPOSAL_CAPS.sectionPages, p.sections.length)],
    ["faq", faq],
    ["links", p.links ? 1 : 0],
    ["schema", p.schema.length],
    ["redirects", p.redirects ? 1 : 0],
    ["slug", Math.min(PROPOSAL_CAPS.slugs, p.slugs.length)],
    ["terms", p.terms.length > 0 ? 1 : 0],
    ["tagline", p.tagline ? 1 : 0],
  ];
  const total = { input: 0, output: 0 };
  for (const [source, n] of calls) {
    const t = callTokens(source);
    total.input += n * t.input;
    total.output += n * t.output;
  }
  return total;
}

/**
 * Expected token use of a proposal run (one attempt per call), from the findings and snapshots
 * alone: no reads, no I/O. `faqPages` is how many pages have qualifying Search Console queries;
 * unknown, it assumes the most. Without a connector, every WordPress-only source counts. With
 * `ctx.settled`, targets that already have an item are left out, as the proposer leaves them out.
 */
export function estimateProposalTokens(ctx: PlanContext, opts: { faqPages?: number } = {}): number {
  const { input, output } = estimateProposalTokenSplit(ctx, opts);
  return input + output;
}

// ------------------------------------------------------------------ Search Console

/** Pages (crawled, live) with queries at average position 4–20 and ≥ 50 impressions in the current window. */
async function faqTargets(db: Db, ctx: ProposalContext): Promise<{ page: PageSnapshot; queries: string[] }[]> {
  const [window] = await db
    .select({ rows: gscWindows.rows })
    .from(gscWindows)
    .where(and(eq(gscWindows.siteId, ctx.siteId), eq(gscWindows.window, "current")));
  if (!window) return [];
  const pages = new Map(ctx.snapshots.filter(live).map((p) => [trimSlash(p.url), p]));
  const byPage = new Map<string, { page: PageSnapshot; impressions: number; queries: { q: string; n: number }[] }>();
  for (const row of window.rows) {
    if (typeof row.page !== "string" || typeof row.query !== "string") continue;
    if (!(row.position >= 4 && row.position <= 20 && row.impressions >= 50)) continue;
    const page = pages.get(trimSlash(row.page));
    if (!page) continue;
    const entry = byPage.get(trimSlash(page.url)) ?? { page, impressions: 0, queries: [] };
    entry.impressions += row.impressions;
    entry.queries.push({ q: row.query, n: row.impressions });
    byPage.set(trimSlash(page.url), entry);
  }
  return [...byPage.values()]
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, PROPOSAL_CAPS.faqPages)
    .map((e) => ({ page: e.page, queries: e.queries.sort((a, b) => b.n - a.n).slice(0, PROPOSAL_CAPS.faqQueries).map((x) => x.q) }));
}

async function lastBusinessType(db: Db, siteId: string): Promise<string | null> {
  const [row] = await db
    .select({ type: auditReports.businessType })
    .from(auditReports)
    .innerJoin(runs, eq(runs.id, auditReports.runId))
    .where(and(eq(runs.siteId, siteId), isNotNull(auditReports.businessType)))
    .orderBy(desc(auditReports.createdAt))
    .limit(1);
  return row?.type ?? null;
}

// ------------------------------------------------------------------ the proposer

class BudgetHit extends Error {}

export function createAiProposer(db: Db, opts: AiProposerOptions): AiProposer {
  const now = opts.now ?? (() => new Date());
  const base = opts.recorder ?? dbStepRecorder(db);
  // Provider error text can echo the prompt (page text) or key material: steps store a fixed label only.
  const recorder: StepRecorder = fixedErrorRecorder(base);

  return {
    async propose(ctx: ProposalContext): Promise<{ drafts: AiDraft[]; outcome: AiOutcome }> {
      const none = (outcome: AiOutcome) => ({ drafts: [] as AiDraft[], outcome });
      const model = opts.model;
      if (!model || ctx.accountId !== opts.accountId) return none("no_key");
      const cred = await getActiveKey(db, opts.accountId, ctx.siteId);
      if (!cred) return none("no_key");

      // What already has an item (deterministic drafts of this run included) is not written again.
      const settled = await loadSettledTargets(db, ctx.siteId);
      const planCtx = { ...ctx, settled };
      const faq = (await faqTargets(db, ctx)).filter((f) => !faqSettled(settled, f.page.url));
      const estimate = estimateProposalTokens(planCtx, { faqPages: faq.length });
      if (estimate === 0) return none("nothing_to_do");
      // Other queued/running paid runs' unspent budgets count too (not this run's own: the estimate stands for it).
      if (cred.cap !== null && (await monthlyTokensCommitted(db, opts.accountId, now(), { excludeRunId: opts.runId })) + estimate > cred.cap) return none("over_cap");

      const p = plan(planCtx);
      const pc: P.PromptContext = { businessType: await lastBusinessType(db, ctx.siteId) };
      const { connector } = ctx;
      const drafts: AiDraft[] = [];
      let calls = 0;

      async function ask<T>(source: P.Source, prompt: string, schema: z.ZodType<T>, writer = false): Promise<T | null> {
        calls++;
        const res = await runAiStep({
          name: `proposal_${source}`,
          runId: opts.runId,
          budget: opts.budget,
          model: writer ? (opts.writerModel ?? model!) : model!,
          schema,
          system: P.SYSTEMS[source],
          prompt,
          maxOutputTokens: P.OUTPUT_TOKENS[source],
          recorder,
          ...(opts.generate ? { generate: opts.generate } : {}),
        });
        if (res.status === "skipped_budget") throw new BudgetHit();
        if (res.status !== "ok") return null;
        // The SDK validates against the schema; checked again here so nothing unexpected gets through.
        const parsed = schema.safeParse(res.value);
        return parsed.success ? parsed.data : null;
      }

      const resolved = new Map<string, Promise<ChangeTarget>>();
      const resolve = (url: string) => {
        if (!resolved.has(url)) {
          resolved.set(
            url,
            connector.resolve(url).catch((err: unknown) => {
              if (err instanceof ConnectorError && err.authFailed) throw err;
              return { url, objectType: null, objectId: null };
            }),
          );
        }
        return resolved.get(url)!;
      };
      const read = async (type: ChangeType, target: ChangeTarget): Promise<string | null | undefined> => {
        const r = await connector.read(type, target);
        return r.ok ? r.value : undefined;
      };
      const wp = (type: ChangeType, target?: ChangeTarget) => supportsType(connector, type, target);
      const add = (type: ChangeType, target: ChangeTarget, proposedValue: string, reason: string, findingCode: string | null = null) =>
        drafts.push({ type, target, proposedValue, reason, findingCode });

      // ---------------------------------------------------------- sources

      /** One item: an error other than the budget or a rejected login skips only this item. */
      async function item(fn: () => Promise<void>): Promise<void> {
        try {
          await fn();
        } catch (err) {
          if (err instanceof BudgetHit || (err instanceof ConnectorError && err.authFailed)) throw err;
          logName("proposals: AI item failed", err);
        }
      }

      /** Links in AI HTML: on this site, or already on the page (in its crawl or the current section). */
      const linksOk = (html: string, page: PageSnapshot, current: string | null = null) =>
        offSiteLinksKnown(html, ctx.siteUrl, [...page.internalLinks, ...page.externalLinks, ...(current ? hrefsIn(current) : [])]);

      async function pageFixes() {
        for (const fix of p.pageFixes) {
          await item(async () => {
            const target = await resolve(fix.page.url);
            // Checked again on the resolved target (the plan matched by address only).
            const title = fix.title && !settled.target("seo_title", target) ? fix.title : undefined;
            const desc = fix.desc && !settled.target("meta_description", target) ? fix.desc : undefined;
            const alts = fix.alts.filter((src) => !settled.target("image_alt", { ...target, imageSrc: src }));
            let excerpt = false;
            if (target.objectType === "post" && wp("excerpt", target) && !settled.target("excerpt", target) && !settled.url("excerpt", fix.page.url)) {
              const current = await read("excerpt", target);
              excerpt = current === null || (typeof current === "string" && current.trim() === "");
            }
            if (!title && !desc && alts.length === 0 && !excerpt) return;
            const out = await ask("pageFix", P.pageFixPrompt(pc, fix.page, { seoTitle: title, metaDescription: desc, alts, excerpt }), P.PageFixSchema);
            if (!out) return;
            /** A field's value, unless it says something HUI never writes (`unfitForPage`). */
            const field = (type: ChangeType, value: unknown, min: number, max: number, reason: string) => {
              const v = plainValue(type, value, min, max);
              return v && !unfitForPage(v, fix.page, reason) ? v : null;
            };
            const newTitle = title && field("seo_title", out.seoTitle, 30, 60, title.reason);
            if (title && newTitle) add("seo_title", target, newTitle, title.reason, title.code);
            const description = desc && field("meta_description", out.metaDescription, 70, 160, desc.reason);
            if (desc && description) add("meta_description", target, description, desc.reason, desc.code);
            const done = new Set<string>();
            for (const a of out.alts ?? []) {
              if (!alts.includes(a.src) || done.has(a.src)) continue;
              const alt = field("image_alt", a.alt, 1, 125, NO_ALT);
              if (!alt) continue;
              done.add(a.src);
              add("image_alt", { ...target, imageSrc: a.src }, alt, NO_ALT, "MISSING_ALT");
            }
            const ex = excerpt ? field("excerpt", out.excerpt, 1, 300, NO_EXCERPT) : null;
            if (ex) add("excerpt", target, ex, NO_EXCERPT);
          });
        }
      }

      async function schema() {
        for (const { page, code } of p.schema) {
          await item(async () => {
            const target = await resolve(page.url);
            if (settled.target("schema_jsonld", target)) return;
            const current = await read("schema_jsonld", target);
            if (current === undefined) return;
            let hui = new Set<string>();
            try {
              hui = current ? jsonLdTypes(JSON.parse(current)) : hui;
            } catch {
              // HUI's own block unreadable: nothing of it to discount.
            }
            const onPage = new Set<string>();
            for (const block of page.jsonLd) jsonLdTypes(block.parsed, onPage);
            const existing = [...onPage].filter((t) => !hui.has(t));
            const out = await ask("schema", P.schemaPrompt(pc, page, existing), P.SchemaJsonSchema);
            if (!out?.jsonLd) return;
            const value = cleanValue("schema_jsonld", out.jsonLd);
            if (!value) return;
            const obj: unknown = JSON.parse(value);
            if ([...jsonLdTypes(obj)].some((t) => existing.includes(t))) return;
            if (hasKey(obj, RATING_KEYS) || !pricesOnPage(obj, page.textSample)) return;
            add(
              "schema_jsonld",
              target,
              value,
              code === "INVALID_JSON_LD" ? "This page's structured data can't be read. This adds a valid block HUI maintains." : "Structured data helps search engines understand this page.",
              code,
            );
          });
        }
      }

      async function redirects() {
        if (!p.redirects) return;
        const { broken, candidates } = p.redirects;
        const out = await ask("redirects", P.redirectPrompt(pc, broken.map((b) => b.url), candidates), P.RedirectSchema);
        const seen = new Set<string>();
        for (const r of out?.redirects ?? []) {
          const from = broken.find((b) => trimSlash(b.url) === trimSlash(r.fromUrl));
          if (!from || r.toUrl.trim().toLowerCase() === "none") continue;
          const to = candidates.find((c) => trimSlash(c.url) === trimSlash(r.toUrl.trim()));
          // Host-pinned: only a crawled page on this site (the WordPress connector checks the host again).
          if (!to || !sameOrigin(to.url, ctx.siteUrl) || trimSlash(to.url) === trimSlash(from.url)) continue;
          const value = cleanValue("redirect", to.url);
          const fromPath = trimSlash(pathOf(from.url) ?? "");
          if (!value || fromPath === "" || seen.has(fromPath)) continue;
          seen.add(fromPath);
          add("redirect", { ...siteTarget(ctx.siteUrl), fromPath }, value, `${fromPath} returns ${from.status}, but other pages still link to it.`, "BROKEN_PAGE");
        }
      }

      async function links() {
        if (!p.links) return;
        const { targets, sources, inbound } = p.links;
        const out = await ask("links", P.linksPrompt(pc, targets, sources), P.LinksSchema);
        const seen = new Set<string>();
        let count = 0;
        for (const l of out?.links ?? []) {
          if (count >= PROPOSAL_CAPS.internalLinks) break;
          await item(async () => {
            const src = sources.find((s) => trimSlash(s.url) === trimSlash(l.sourceUrl));
            const tgt = targets.find((t) => trimSlash(t.url) === trimSlash(l.targetUrl));
            if (!src || !tgt || src === tgt) return;
            if (src.internalLinks.some((x) => trimSlash(x) === trimSlash(tgt.url))) return;
            const phrase = plainText(l.phrase, 2, 80);
            if (!phrase || phrase.split(" ").length > 8 || occurrences(src.textSample, phrase) !== 1) return;
            const key = `${trimSlash(src.url)}|${phrase.toLowerCase()}`;
            if (seen.has(key)) return;
            const linkTarget = { ...(await resolve(src.url)), anchorText: phrase, linkTo: tgt.url };
            if (settled.target("internal_link", linkTarget)) return;
            seen.add(key);
            count++;
            const n = inbound.get(trimSlash(tgt.url)) ?? 0;
            add(
              "internal_link",
              linkTarget,
              linkedForm(phrase, tgt.url),
              `${n === 0 ? "No other page links" : "Only one other page links"} to ${pathOf(tgt.url) ?? tgt.url}.`,
            );
          });
        }
      }

      async function sections() {
        let done = 0;
        for (const page of p.sections) {
          if (done >= PROPOSAL_CAPS.sectionPages) break;
          await item(async () => {
            const target = await resolve(page.url);
            if (settled.page("content_edit", target)) return;
            let chosen: { heading: string; current: string } | null = null;
            for (const heading of [...page.h2, ...page.h3].slice(0, PROPOSAL_CAPS.sectionReads)) {
              const current = await read("content_edit", { ...target, sectionHeading: heading });
              // Never an empty section, nor one with images, tables or figures (the write would be lossy).
              if (typeof current !== "string" || current.trim() === "" || LOSSY_SECTION.test(current)) continue;
              chosen = { heading, current };
              break;
            }
            if (!chosen) return;
            done++;
            const out = await ask("section", P.sectionPrompt(pc, page, chosen.heading, chosen.current), P.SectionSchema, true);
            if (!out || collapse(out.heading) !== collapse(chosen.heading)) return;
            const value = cleanValue("content_edit", out.html);
            if (!value || LOSSY_SECTION.test(value)) return;
            // A heading at the section's own level (or above) would end the section early: the next read would differ.
            const level = page.h2.some((h) => collapse(h) === collapse(chosen!.heading)) ? 2 : 3;
            if ([...value.matchAll(/<h([1-6])\b/gi)].some((m) => Number(m[1]) <= level)) return;
            if (!linksOk(value, page, chosen.current)) return;
            add(
              "content_edit",
              { ...target, sectionHeading: chosen.heading },
              value,
              "This page has little text. This rewrite of one section uses only what the page already says.",
              "THIN_CONTENT",
            );
          });
        }
      }

      async function faqAndSummary() {
        for (const { page, queries } of faq) {
          await item(async () => {
            const target = await resolve(page.url);
            const faqOpen = !settled.target("faq_section", target) && !settled.url("faq_section", page.url);
            const summaryOpen = !settled.target("summary_block", target) && !settled.url("summary_block", page.url);
            if (!faqOpen && !summaryOpen) return;
            const [faqNow, summaryNow] = [await read("faq_section", target), await read("summary_block", target)];
            // Only where HUI's block isn't there yet (and the page could be read), and no item exists for it.
            const wantFaq = faqOpen && faqNow === null;
            const wantSummary = summaryOpen && summaryNow === null;
            if (!wantFaq && !wantSummary) return;
            const out = await ask("faq", P.faqPrompt(pc, page, queries), P.FaqSchema, true);
            if (!out) return;
            const pairs = out.faq.map((x) => ({ q: plainText(x.question, 5, 200), a: plainText(x.answer, 2, 600) }));
            if (wantFaq && pairs.length >= 3 && pairs.length <= 6 && pairs.every((x) => x.q && x.a)) {
              const value = cleanValue("faq_section", pairs.map((x) => `<h3>${escapeHtml(x.q!)}</h3><p>${escapeHtml(x.a!)}</p>`).join(""));
              if (value && linksOk(value, page)) {
                add("faq_section", target, value, "This page shows up in searches below the top results. A short FAQ from the page's own facts answers what people search for.");
              }
            }
            const summary = wantSummary ? plainText(out.summary, 20, 800) : null;
            if (summary && summary.split(" ").length <= SUMMARY_WORDS) {
              const value = cleanValue("summary_block", `<p>${escapeHtml(summary)}</p>`);
              if (value && linksOk(value, page)) add("summary_block", target, value, "A short summary helps readers, and AI assistants, see what this page covers.");
            }
          });
        }
      }

      async function slugs() {
        let n = 0;
        for (const { page, slug } of p.slugs) {
          if (n >= PROPOSAL_CAPS.slugs) break;
          await item(async () => {
            const target = await resolve(page.url);
            if ((target.objectType !== "post" && target.objectType !== "page") || !wp("slug_change", target)) return;
            if (settled.target("slug_change", target)) return;
            n++;
            const out = await ask("slug", P.slugPrompt(pc, page, slug), P.SlugSchema);
            if (!out) return;
            const value = cleanValue("slug_change", out.slug.trim());
            if (!value || value !== out.slug || value === slug) return;
            add("slug_change", target, value, slug.length > SLUG_MAX ? "This page address is very long." : "This page address is only numbers; a few words say what the page is.");
          });
        }
      }

      async function terms() {
        if (p.terms.length === 0 || !connector.categories) return;
        const cats = await connector.categories();
        const fallback = cats.defaultName;
        if (!fallback) return;
        const options = cats.names.filter((n) => termKey(n) !== termKey(fallback)).slice(0, P.MAX_CATEGORIES);
        if (options.length === 0) return;
        const posts: { page: PageSnapshot; target: ChangeTarget; tags: string[] }[] = [];
        for (const page of p.terms) {
          if (posts.length >= PROPOSAL_CAPS.termPosts) break;
          await item(async () => {
            const target = await resolve(page.url);
            if (target.objectType !== "post" || !wp("post_terms", target) || settled.target("post_terms", target)) return;
            const current = await read("post_terms", target);
            if (typeof current !== "string") return;
            let parsed: { categories?: unknown; tags?: unknown };
            try {
              parsed = JSON.parse(current) as typeof parsed;
            } catch {
              return;
            }
            const categories = Array.isArray(parsed.categories) ? parsed.categories : [];
            const tags = Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === "string") : [];
            if (categories.length === 1 && typeof categories[0] === "string" && termKey(categories[0]) === termKey(fallback)) posts.push({ page, target, tags });
          });
        }
        if (posts.length === 0) return;
        const out = await ask("terms", P.termsPrompt(pc, options, fallback, posts.map((x) => x.page)), P.TermsSchema);
        const done = new Set<PageSnapshot>();
        for (const s of out?.posts ?? []) {
          const post = posts.find((x) => trimSlash(x.page.url) === trimSlash(s.url));
          if (!post || done.has(post.page)) continue;
          const names = s.categories.map((c) => options.find((o) => termKey(o) === termKey(c)));
          if (names.length === 0 || names.length > 3 || names.some((n) => n === undefined)) continue;
          const value = cleanValue("post_terms", JSON.stringify({ categories: [...new Set(names as string[])], tags: post.tags }));
          if (!value) continue;
          done.add(post.page);
          add("post_terms", post.target, value, `This post is filed only under "${fallback}".`);
        }
      }

      async function tagline() {
        if (!p.tagline) return;
        const target = siteTarget(ctx.siteUrl);
        if (!wp("site_tagline", target)) return;
        const current = await read("site_tagline", target);
        if (current === undefined) return;
        const now = (current ?? "").trim();
        if (now !== "" && now !== WP_DEFAULT_TAGLINE) return;
        const out = await ask("tagline", P.taglinePrompt(pc, p.tagline), P.TaglineSchema);
        const value = plainValue("site_tagline", out?.tagline, 1, TAGLINE_MAX);
        if (value) add("site_tagline", target, value, now === "" ? "Your site has no tagline." : `Your tagline is WordPress's default, "${WP_DEFAULT_TAGLINE}".`);
      }

      // Most useful first: when the budget runs out, the rest waits for the next run.
      const sources = [pageFixes, schema, redirects, links, sections, faqAndSummary, slugs, terms, tagline];
      try {
        for (const source of sources) await item(source);
      } catch (err) {
        if (err instanceof BudgetHit) return { drafts, outcome: "budget_hit" };
        throw err;
      }
      return { drafts, outcome: calls === 0 ? "nothing_to_do" : "ran" };
    },
  };
}
