/**
 * AI output is untrusted. Every proposed value passes one of these before it is stored and
 * again before it is written. Functions returning `string | null` reject (null) values that
 * can't be made safe; the caller drops the proposal.
 */
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

/**
 * The longest value HUI writes per plain-text type, on every platform (they started as the
 * WordPress plugin's own limits in class-hui-meta.php), and the owner's edit limits in the queue.
 */
export const TEXT_LIMIT = {
  seo_title: 300,
  meta_description: 1000,
  canonical: 2000,
  excerpt: 1000,
  image_alt: 300,
  site_tagline: 200,
  seo_template: 300,
} as const;

/** Elements dropped together with everything inside them. */
const DROP = new Set([
  "script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "math",
  "form", "input", "button", "select", "option", "textarea", "head", "title", "img",
  "video", "audio", "picture", "source", "canvas", "link", "meta", "base", "frame", "frameset",
]);
const ALLOWED = new Set(["p", "h2", "h3", "ul", "ol", "li", "strong", "em", "a"]);
const RENAME: Record<string, string> = { b: "strong", i: "em" };
const SAFE_HREF = /^(https?:\/\/[^\s]+|\/(?![/\\])[^\s]*)$/i;

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, "&quot;");

function textWithoutDropped(html: string): string {
  const $ = cheerio.load(html, null, false);
  $([...DROP].join(",")).remove();
  return $.root().text();
}

/** Tags, newlines and angle brackets removed; null when empty or longer than `maxLen`. */
export function sanitizePlainText(s: string, maxLen: number): string | null {
  const text = textWithoutDropped(s)
    .replace(/[<>]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "" || text.length > maxLen) return null;
  return text;
}

/** Reduces HTML to `p, h2, h3, ul, ol, li, strong, em, a[href]` (http(s) or `/` paths only). */
export function sanitizeSectionHtml(html: string): string {
  const $ = cheerio.load(html, null, false);
  const render = (nodes: AnyNode[]): string =>
    nodes
      .map((node) => {
        if (node.type === "text") return escapeText(node.data);
        if (node.type !== "tag") return ""; // comments, directives, script/style/cdata
        const name = RENAME[node.name] ?? node.name;
        if (DROP.has(name)) return "";
        const inner = render(node.children);
        if (!ALLOWED.has(name)) return inner;
        if (name === "a") {
          const href = (node.attribs.href ?? "").trim();
          return SAFE_HREF.test(href) ? `<a href="${escapeAttr(href)}">${inner}</a>` : inner;
        }
        return `<${name}>${inner}</${name}>`;
      })
      .join("");
  return render($.root().contents().toArray()).trim();
}

/** Lowercase a–z, 0–9 and hyphens, 3–75 chars, not numeric-only; null otherwise. */
export function sanitizeSlug(s: string): string | null {
  const slug = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length < 3 || slug.length > 75 || /^[0-9-]+$/.test(slug)) return null;
  return slug;
}

const JSONLD_TYPES = new Set([
  "Article", "BlogPosting", "FAQPage", "Product", "Organization", "WebSite", "BreadcrumbList", "LocalBusiness",
]);
const JSONLD_MAX = 20_000;

function hasAngleBracket(v: unknown): boolean {
  if (typeof v === "string") return v.includes("<");
  if (Array.isArray(v)) return v.some(hasAngleBracket);
  if (v && typeof v === "object") {
    return Object.entries(v).some(([k, x]) => k.includes("<") || hasAngleBracket(x));
  }
  return false;
}

/** A schema.org JSON-LD object of an allowed `@type`, re-stringified compactly; null otherwise. */
export function sanitizeJsonLd(s: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(s);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj["@context"] !== "https://schema.org" && obj["@context"] !== "https://schema.org/") return null;
  const types = Array.isArray(obj["@type"]) ? obj["@type"] : [obj["@type"]];
  if (types.length === 0 || !types.every((t) => typeof t === "string" && JSONLD_TYPES.has(t))) return null;
  if (hasAngleBracket(obj)) return null;
  const out = JSON.stringify(obj);
  return out.length <= JSONLD_MAX ? out : null;
}

const ROBOTS_LINE = /^\s*(#.*|(user-agent|allow|disallow|sitemap|crawl-delay)\s*:.*)?$/i;
const ROBOTS_MAX = 5_000;

const lines = (s: string) => s.replace(/\r\n?/g, "\n").split("\n");

/** Keeps only User-agent/Allow/Disallow/Sitemap/Crawl-delay, comments and blank lines. */
export function sanitizeRobotsTxt(s: string): string | null {
  const kept = lines(s)
    .map((l) => l.trimEnd())
    .filter((l) => ROBOTS_LINE.test(l) && !l.includes("<"));
  const text = kept.join("\n").trim();
  if (!/^\s*(user-agent|allow|disallow|sitemap|crawl-delay)\s*:/im.test(text)) return null;
  return text.length <= ROBOTS_MAX ? text : null;
}

/** `<` opening anything tag-like (`<b`, `</`, `<!`, `<?`), except a Markdown autolink `<http(s)://…>`. */
const TAG_LIKE = /<(?!https?:\/\/[^\s<>]*>)[A-Za-z!/?]/;
const LLMS_MAX = 20_000;

/**
 * Markdown text only. Any HTML-like markup is rejected (null) rather than stripped: a
 * single-pass strip can be bypassed (`<<b>script>`), and there is no reason for tags here.
 */
export function sanitizeLlmsTxt(s: string): string | null {
  if (TAG_LIKE.test(s)) return null;
  const text = lines(s)
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
  if (text === "" || text.length > LLMS_MAX) return null;
  return text;
}
