/**
 * Reads a change type's current value from a live page (or the site's robots.txt / llms.txt).
 * Value forms shared with the WordPress connector:
 * - `broken_link_fix`: current form `<a href="{linkHref}">{text}</a>` (see `linkedForm`);
 *   once unwrapped, the link's text (`target.anchorText`), which is the proposed value.
 * - `internal_link`: current form is the phrase (`target.anchorText`); proposed form is
 *   `linkedForm(phrase, target.linkTo)`.
 * - `faq_section` / `summary_block`: the inside of the HUI-marked block, or null.
 */
import * as cheerio from "cheerio";
import { canonicalizeLink } from "@/lib/crawl/url";
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { escapeAttr, escapeHtml, markedBlockState, phraseState } from "./content";

export type HtmlFieldResult = { ok: true; value: string | null } | { ok: false; reason: string };

export interface ReadExtra {
  robotsTxt?: string | null;
  llmsTxt?: string | null;
}

/** Types whose live value can't be seen on the page; the owner confirms them with "Mark as done". */
export const NOT_READABLE_FROM_HTML: ChangeType[] = [
  "excerpt", "post_terms", "slug_change", "redirect", "site_tagline", "seo_template",
];
export const NOT_READABLE_REASON =
  "HUI can't check this on your live page. Use Mark as done after you make the change.";

const HEADING = /^h([1-6])$/;
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const fail = (reason: string): HtmlFieldResult => ({ ok: false, reason });
const ok = (value: string | null): HtmlFieldResult => ({ ok: true, value });

export function linkedForm(text: string, href: string): string {
  return `<a href="${escapeAttr(href)}">${escapeHtml(text)}</a>`;
}

/** `readHtmlField` with unreadable values collapsed to null. */
export function readFieldFromHtml(
  type: ChangeType,
  target: ChangeTarget,
  html: string,
  extra?: ReadExtra,
): string | null {
  const r = readHtmlField(type, target, html, extra);
  return r.ok ? r.value : null;
}

export function readHtmlField(
  type: ChangeType,
  target: ChangeTarget,
  html: string,
  extra?: ReadExtra,
): HtmlFieldResult {
  if (NOT_READABLE_FROM_HTML.includes(type)) return fail(NOT_READABLE_REASON);
  if (type === "robots_txt" || type === "llms_txt") {
    const value = type === "robots_txt" ? extra?.robotsTxt : extra?.llmsTxt;
    return value === undefined ? fail(`Could not read ${type === "robots_txt" ? "robots.txt" : "llms.txt"}.`) : ok(value);
  }
  if (type === "faq_section" || type === "summary_block") {
    const m = markedBlockState(html, type === "faq_section" ? "faq" : "summary");
    if (m.status === "bad") return fail("The page has more than one HUI block of this kind.");
    return ok(m.status === "one" ? m.html : null);
  }

  const $ = cheerio.load(html);
  let base = target.url;
  const baseHref = $("base[href]").first().attr("href");
  if (baseHref) base = canonicalizeLink(baseHref, target.url) ?? target.url;
  const resolve = (u: string | undefined) => (u ? canonicalizeLink(u, base) : null);

  switch (type) {
    case "seo_title": {
      const el = $("head title, title").first();
      return ok(el.length ? collapse(el.text()) || null : null);
    }
    case "meta_description":
      return ok($("meta[name='description' i]").first().attr("content")?.trim() || null);
    case "canonical":
      return ok(resolve($("link[rel~='canonical' i][href]").first().attr("href")));
    case "noindex": {
      const robots = $("meta[name='robots' i]").first().attr("content") ?? "";
      return ok(/\bnoindex\b/i.test(robots) ? "noindex" : "index");
    }
    case "schema_jsonld": {
      const scripts = $("script[type='application/ld+json' i][data-hui='1']");
      if (scripts.length > 1) return fail("The page has more than one HUI JSON-LD block.");
      return ok(scripts.length ? scripts.first().text().trim() || null : null);
    }
    case "image_alt": {
      if (!target.imageSrc) return fail("No image given.");
      const wanted = resolve(target.imageSrc);
      const alts = $("img")
        .toArray()
        .filter((el) => ["src", "data-src", "data-lazy-src"].some((a) => wanted && resolve($(el).attr(a)) === wanted))
        .map((el) => $(el).attr("alt") ?? null);
      if (alts.length === 0) return fail("Image not found on the page.");
      return new Set(alts).size === 1 ? ok(alts[0]) : fail("The image appears more than once with different alt text.");
    }
    case "broken_link_fix": {
      if (!target.linkHref) return fail("No link given.");
      const wanted = resolve(target.linkHref);
      const texts = $("a[href]")
        .toArray()
        .filter((el) => wanted !== null && resolve($(el).attr("href")) === wanted)
        .map((el) => collapse($(el).text()));
      if (texts.length > 0) {
        return new Set(texts).size === 1
          ? ok(linkedForm(texts[0], target.linkHref))
          : fail("The link appears more than once with different text.");
      }
      // Link gone: count it as fixed only when its text appears exactly once as plain text
      // in the page body (nav, header, footer and aside ignored), so a menu item with the
      // same words can't "verify" the fix.
      if (
        target.anchorText &&
        phraseState(html, target.anchorText, target.linkHref, base, { skipChrome: true }).unlinked === 1
      ) {
        return ok(target.anchorText);
      }
      return fail("Link not found on the page.");
    }
    case "internal_link": {
      if (!target.anchorText || !target.linkTo) return fail("No phrase or link target given.");
      const state = phraseState(html, target.anchorText, target.linkTo, base);
      if (state.linked > 0) return ok(linkedForm(target.anchorText, target.linkTo));
      if (state.unlinked > 0) return ok(target.anchorText);
      return fail("Phrase not found on the page.");
    }
    case "content_edit": {
      if (!target.sectionHeading) return fail("No section heading given.");
      const wantedHeading = collapse(target.sectionHeading);
      const headings = $("h1, h2, h3, h4, h5, h6")
        .toArray()
        .filter((el) => collapse($(el).text()) === wantedHeading);
      if (headings.length !== 1) return fail("Section heading not found exactly once on the page.");
      const level = Number(headings[0].name.slice(1));
      let out = "";
      for (let n = headings[0].nextSibling; n; n = n.nextSibling) {
        const tag = n.type === "tag" ? HEADING.exec(n.name) : null;
        if (tag && Number(tag[1]) <= level) break;
        if (n.type === "comment" && /^\s*\/?hui:/.test(n.data)) break;
        out += $.html(n);
      }
      return ok(out.trim() || null);
    }
    default:
      return fail(NOT_READABLE_REASON);
  }
}
