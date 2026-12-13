import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { canonicalizeLink, isSameSite } from "./url";
import type { ExtractInput, JsonLdBlock, PageSnapshot } from "./types";

const EXCLUDED_TEXT_TAGS = new Set(["script", "style", "nav", "footer", "noscript", "template"]);
const MIXED_CONTENT_SELECTORS: [string, string][] = [
  ["img[src]", "src"],
  ["script[src]", "src"],
  ["link[rel~='stylesheet'][href]", "href"],
  ["iframe[src]", "src"],
  ["source[src]", "src"],
  ["video[src]", "src"],
  ["audio[src]", "src"],
];

const TEXT_SAMPLE_WORDS = 1_500;
/** Hard character cap on textSample: a page with no spaces (CJK) or giant "words" stays small. */
export const TEXT_SAMPLE_MAX_CHARS = 10_000;
const isWord = (t: string) => /[\p{L}\p{N}]/u.test(t);

/** First `max` words of already-collapsed text (same word definition as wordCount), original case kept, at most maxChars characters. */
function firstWords(text: string, max: number, maxChars: number): string {
  if (text === "") return "";
  const kept: string[] = [];
  let words = 0;
  for (const token of text.split(" ")) {
    if (isWord(token)) {
      if (words === max) break;
      words++;
    }
    kept.push(token);
  }
  let out = kept.join(" ");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars);
    // Do not leave half a surrogate pair at the end.
    if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  }
  return out;
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

function collectText(node: AnyNode, out: string[]): void {
  if (node.type === "text") {
    out.push(node.data);
    return;
  }
  if (node.type === "tag" || node.type === "script" || node.type === "style") {
    if (EXCLUDED_TEXT_TAGS.has(node.name)) return;
  }
  if ("children" in node) {
    // Space between sibling nodes so "<p>a</p><p>b</p>" is two words, not one.
    for (const child of node.children) {
      collectText(child, out);
      out.push(" ");
    }
  }
}

function parseJsonLd(raw: string): JsonLdBlock {
  try {
    return { raw, parsed: JSON.parse(raw) as unknown, error: null };
  } catch (e) {
    return { raw, parsed: null, error: e instanceof Error ? e.message : "Invalid JSON" };
  }
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

export function extractPage(input: ExtractInput, origin: string): PageSnapshot {
  const $ = cheerio.load(input.html);

  // Respect <base href> for resolving relative URLs.
  let base = input.url;
  const baseHref = $("base[href]").first().attr("href");
  if (baseHref) base = canonicalizeLink(baseHref, input.url) ?? input.url;
  const resolve = (href: string | undefined) => (href ? canonicalizeLink(href, base) : null);

  const titleEl = $("head title, title").first();
  const title = titleEl.length ? collapse(titleEl.text()) : null;
  const metaDescription = $("meta[name='description' i]").first().attr("content");
  const robotsMeta = $("meta[name='robots' i]").first().attr("content");
  const canonical = resolve($("link[rel~='canonical' i][href]").first().attr("href"));
  const lang = $("html").attr("lang")?.trim() || null;

  const headings = (tag: string) =>
    $(tag)
      .toArray()
      .map((el) => collapse($(el).text()));

  const textParts: string[] = [];
  $("body")
    .toArray()
    .forEach((el) => collectText(el, textParts));
  const bodyText = collapse(textParts.join(" "));
  const wordCount = bodyText === "" ? 0 : bodyText.split(" ").filter(isWord).length;
  const contentHash = createHash("sha256").update(bodyText.toLowerCase()).digest("hex");

  const links = dedupe(
    $("a[href]")
      .toArray()
      .map((el) => resolve($(el).attr("href")))
      .filter((l): l is string => l !== null),
  );

  const images: PageSnapshot["images"] = [];
  $("img[src]").each((_, el) => {
    const src = resolve($(el).attr("src"));
    if (src) images.push({ src, alt: $(el).attr("alt") ?? null });
  });

  const jsonLd = $("script[type='application/ld+json' i]")
    .toArray()
    .map((el) => parseJsonLd($(el).text().trim()));

  const hreflang: PageSnapshot["hreflang"] = [];
  $("link[rel~='alternate' i][hreflang][href]").each((_, el) => {
    const href = resolve($(el).attr("href"));
    const l = $(el).attr("hreflang")?.trim();
    if (href && l) hreflang.push({ lang: l, href });
  });

  const isHttps = new URL(input.url).protocol === "https:";
  const mixedContent: string[] = [];
  if (isHttps) {
    for (const [selector, attr] of MIXED_CONTENT_SELECTORS) {
      $(selector).each((_, el) => {
        const resolved = resolve($(el).attr(attr));
        if (resolved?.startsWith("http:")) mixedContent.push(resolved);
      });
    }
  }

  return {
    url: input.url,
    status: input.status,
    redirectChain: input.redirectChain,
    contentType: input.contentType,
    title,
    metaDescription: metaDescription?.trim() ?? null,
    canonical,
    robotsMeta: robotsMeta?.trim() ?? null,
    xRobotsTag: input.xRobotsTag,
    h1: headings("h1"),
    h2: headings("h2"),
    h3: headings("h3"),
    wordCount,
    textSample: firstWords(bodyText, TEXT_SAMPLE_WORDS, TEXT_SAMPLE_MAX_CHARS),
    internalLinks: links.filter((l) => isSameSite(l, origin)),
    externalLinks: links.filter((l) => !isSameSite(l, origin)),
    images,
    jsonLd,
    hreflang,
    lang,
    contentHash,
    isHttps,
    mixedContent: dedupe(mixedContent),
    truncated: input.truncated,
  };
}
