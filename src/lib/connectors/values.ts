/**
 * The one place values are canonicalised for comparison. The stale check (and read-back
 * verification) compares `normalizeValue` outputs, never raw strings.
 */
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import type { ChangeType } from "@/lib/queue/types";

const HTML_TYPES: ChangeType[] = ["content_edit", "faq_section", "summary_block"];
const TEXT_FILES: ChangeType[] = ["robots_txt", "llms_txt"];
const KEEP_SPACING: ChangeType[] = ["seo_template", "redirect", "canonical", "slug_change"];

export function normalizeValue(type: ChangeType, raw: string | null): string | null {
  if (raw === null) return null;
  let out: string;
  if (type === "post_terms") out = normalizeTerms(raw);
  else if (type === "schema_jsonld") out = normalizeJson(raw);
  else if (TEXT_FILES.includes(type)) out = normalizeTextFile(raw);
  else if (type === "noindex") out = normalizeNoindex(raw);
  else if (HTML_TYPES.includes(type)) out = normalizeHtml(raw);
  else if (KEEP_SPACING.includes(type)) out = raw.trim();
  else out = raw.replace(/\s+/g, " ").trim();
  return out === "" ? null : out;
}

const termList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === "string")
    ? [...new Set(v.map((x: string) => x.trim().toLowerCase()).filter((x) => x !== ""))].sort()
    : null;

/** `["A","b"]` or `{ categories: [...], tags: [...] }`: names trimmed, lower-cased, sorted. */
function normalizeTerms(raw: string): string {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return raw.trim();
  }
  const list = termList(v);
  if (list) return JSON.stringify(list);
  if (v && typeof v === "object") {
    const obj: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) {
      const value = (v as Record<string, unknown>)[key];
      obj[key] = termList(value) ?? value;
    }
    return JSON.stringify(obj);
  }
  return raw.trim();
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

function normalizeJson(raw: string): string {
  try {
    return JSON.stringify(sortKeys(JSON.parse(raw)));
  } catch {
    return raw.trim();
  }
}

function normalizeTextFile(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trimEnd();
}

const VALUED_DIRECTIVE = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)\s*:/;

/**
 * True when a robots meta or X-Robots-Tag value hides the page: a whole `noindex` or `none`
 * directive (optionally for one crawler, `googlebot: noindex`). `max-image-preview:none` and
 * the like are not.
 */
export function robotsHides(value: string | null | undefined): boolean {
  return (value ?? "")
    .toLowerCase()
    .split(",")
    .map((d) => d.trim())
    .filter((d) => !VALUED_DIRECTIVE.test(d))
    .some((d) => /^(noindex|none)$/.test(d.replace(/^[a-z0-9_-]+\s*:\s*/, "")));
}

function normalizeNoindex(raw: string): string {
  const v = raw.trim().toLowerCase();
  return /\bnoindex\b/.test(v) || v === "true" || v === "1" ? "noindex" : "index";
}

/**
 * HTML compared by structure and text: comments (Gutenberg block comments) dropped, `class`
 * and `id` dropped (WordPress adds them when rendering), other attributes sorted, whitespace
 * collapsed and removed between tags, typographic quotes folded.
 */
function normalizeHtml(raw: string): string {
  const $ = cheerio.load(raw, null, false);
  const render = (nodes: AnyNode[]): string =>
    nodes
      .map((n) => {
        if (n.type === "text") return n.data.replace(/\s+/g, " ");
        if (n.type !== "tag" && n.type !== "script" && n.type !== "style") return "";
        const attrs = Object.keys(n.attribs)
          .filter((k) => k !== "class" && k !== "id")
          .sort()
          .map((k) => ` ${k}="${n.attribs[k]}"`)
          .join("");
        return `<${n.name}${attrs}>${render(n.children)}</${n.name}>`;
      })
      .join("");
  return render($.root().contents().toArray())
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s*(<[^>]+>)\s*/g, "$1")
    .trim();
}
