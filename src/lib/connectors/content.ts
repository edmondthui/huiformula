/**
 * Edits of raw post HTML (WordPress `content.raw`). Ruling P2: every edit locates its target
 * with parse5 source offsets and splices the ORIGINAL string; the document is never
 * re-serialized, so everything outside the changed span (Gutenberg block comments, entities,
 * line endings, odd markup) stays byte-identical. Each edit returns null unless its target is
 * found exactly once.
 *
 * URL matching (`src`, `href`): an attribute matches when it equals the wanted value as
 * written, or when both resolve to the same absolute URL (hash ignored). Relative values
 * are only resolved when a `baseUrl` (the post's URL) is given.
 */
import * as cheerio from "cheerio";
import { canonicalizeLink } from "@/lib/crawl/url";
import { sanitizeSectionHtml } from "./sanitize";

interface Loc {
  startOffset: number;
  endOffset: number;
  startTag?: Loc;
  endTag?: Loc;
  attrs?: Record<string, Loc>;
}
interface HNode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: HNode[];
  parent?: HNode | null;
  sourceCodeLocation?: Loc | null;
}

export type Marker = "faq" | "summary";
const MARKERS: Marker[] = ["faq", "summary"];

const HEADING = /^h([1-6])$/;
/** Text inside these never counts as linkable text. */
const NON_TEXT = new Set([
  "a", "h1", "h2", "h3", "h4", "h5", "h6", "script", "style", "textarea", "title",
  "code", "pre", "button", "select", "option", "noscript", "template",
]);
const WP_OPENER = /^\s*wp:[a-z][\w/-]*(\s|$)/;
const WP_HEADING_CLOSER = /^\s*\/wp:heading\s*$/;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

function parse(html: string): HNode {
  return cheerio.load(html, { sourceCodeLocationInfo: true }, false).root()[0] as unknown as HNode;
}

function* walk(node: HNode): Generator<HNode> {
  for (const child of node.children ?? []) {
    yield child;
    yield* walk(child);
  }
}

function isElement(n: HNode): boolean {
  return n.type === "tag" || n.type === "script" || n.type === "style";
}

function elements(root: HNode, name: string): HNode[] {
  return [...walk(root)].filter((n) => isElement(n) && n.name === name);
}

function textOf(n: HNode): string {
  if (n.type === "text") return n.data ?? "";
  return (n.children ?? []).map(textOf).join("");
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const isBlank = (n: HNode) => n.type === "text" && (n.data ?? "").trim() === "";
const commentIs = (n: HNode | undefined, re: RegExp) => n?.type === "comment" && re.test(n.data ?? "");

function canon(url: string, baseUrl?: string): string | null {
  if (baseUrl) return canonicalizeLink(url, baseUrl);
  return /^https?:\/\//i.test(url.trim()) ? canonicalizeLink(url, url.trim()) : null;
}

/** Whether attribute value `raw` points at `wanted` (see file comment). */
export function urlMatches(raw: string, wanted: string, baseUrl?: string): boolean {
  if (raw.trim() === wanted.trim()) return true;
  const a = canon(raw, baseUrl);
  return a !== null && a === canon(wanted, baseUrl);
}

function only<T>(items: T[]): T | null {
  return items.length === 1 ? items[0] : null;
}

function splice(html: string, start: number, end: number, insert: string): string {
  return html.slice(0, start) + insert + html.slice(end);
}

// ---------------------------------------------------------------- HUI-marked blocks

type MarkedState =
  | { status: "none" }
  | { status: "bad" }
  | { status: "one"; open: Loc; close: Loc };

function findMarked(root: HNode, marker: Marker): MarkedState {
  const comments = [...walk(root)].filter((n) => n.type === "comment");
  const opens = comments.filter((n) => (n.data ?? "").trim() === `hui:${marker}`);
  const closes = comments.filter((n) => (n.data ?? "").trim() === `/hui:${marker}`);
  if (opens.length === 0 && closes.length === 0) return { status: "none" };
  if (opens.length !== 1 || closes.length !== 1) return { status: "bad" };
  const open = opens[0].sourceCodeLocation;
  const close = closes[0].sourceCodeLocation;
  if (!open || !close || opens[0].parent !== closes[0].parent || open.endOffset > close.startOffset) {
    return { status: "bad" };
  }
  return { status: "one", open, close };
}

/** Offset ranges covered by HUI blocks; null when any marker is malformed. */
function huiRanges(root: HNode): [number, number][] | null {
  const ranges: [number, number][] = [];
  for (const marker of MARKERS) {
    const m = findMarked(root, marker);
    if (m.status === "bad") return null;
    if (m.status === "one") ranges.push([m.open.startOffset, m.close.endOffset]);
  }
  return ranges;
}

const inRanges = (offset: number, ranges: [number, number][]) =>
  ranges.some(([s, e]) => offset >= s && offset < e);

/** The block's inner HTML, `none` when absent, `bad` when duplicated or malformed. */
export function markedBlockState(
  html: string,
  marker: Marker,
): { status: "none" } | { status: "bad" } | { status: "one"; html: string } {
  const m = findMarked(parse(html), marker);
  if (m.status !== "one") return m;
  return { status: "one", html: html.slice(m.open.endOffset, m.close.startOffset).trim() };
}

export function getMarkedBlock(html: string, marker: Marker): string | null {
  const m = markedBlockState(html, marker);
  return m.status === "one" ? m.html : null;
}

/** Sanitized HTML, as Gutenberg blocks when the post uses them. Empty → null. */
function prepareContent(newHtml: string, blockMode: boolean): string | null {
  const clean = sanitizeSectionHtml(newHtml).trim();
  if (clean === "") return null;
  return blockMode ? toBlocks(clean) : clean;
}

function toBlocks(cleanHtml: string): string {
  const $ = cheerio.load(cleanHtml, null, false);
  const blocks: string[] = [];
  let inline = "";
  const flush = () => {
    if (inline.trim() !== "") blocks.push(wrap("paragraph", `<p>${inline.trim()}</p>`));
    inline = "";
  };
  for (const node of $.root().contents().toArray()) {
    const name = node.type === "tag" ? node.name : null;
    const outer = $.html(node);
    if (name === "p") {
      flush();
      blocks.push(wrap("paragraph", outer));
    } else if (name === "ul" || name === "ol") {
      flush();
      blocks.push(wrap(name === "ol" ? 'list {"ordered":true}' : "list", outer));
    } else if (name && HEADING.test(name)) {
      flush();
      const level = Number(name.slice(1));
      blocks.push(wrap(level === 2 ? "heading" : `heading {"level":${level}}`, outer));
    } else {
      inline += outer;
    }
  }
  flush();
  return blocks.join("\n\n");
}

function wrap(block: string, html: string): string {
  const name = block.split(" ")[0];
  return `<!-- wp:${block} -->\n${html}\n<!-- /wp:${name} -->`;
}

const usesBlocks = (html: string) => /<!--\s*wp:/.test(html);

/** Before `node`, or before the block-opener comment directly in front of it. */
function startIncludingOpener(node: HNode): number {
  const siblings = node.parent?.children ?? [];
  let i = siblings.indexOf(node) - 1;
  while (i >= 0 && isBlank(siblings[i])) i--;
  const prev = siblings[i];
  if (i >= 0 && commentIs(prev, WP_OPENER) && prev.sourceCodeLocation) {
    return prev.sourceCodeLocation.startOffset;
  }
  return node.sourceCodeLocation!.startOffset;
}

/**
 * FAQ is appended at the end; summary goes before the first top-level heading or paragraph.
 * `null` removes the block and the separator HUI added, restoring the original exactly.
 */
export function setMarkedBlock(html: string, marker: Marker, newHtml: string | null): string | null {
  const root = parse(html);
  const m = findMarked(root, marker);
  if (m.status === "bad") return null;
  if (newHtml === null) {
    if (m.status === "none") return null;
    let start = m.open.startOffset;
    let end = m.close.endOffset;
    if (marker === "faq" && html.slice(start - 2, start) === "\n\n") start -= 2;
    if (marker === "summary" && html.slice(end, end + 2) === "\n\n") end += 2;
    return splice(html, start, end, "");
  }
  const content = prepareContent(newHtml, usesBlocks(html));
  if (content === null) return null;
  if (m.status === "one") return splice(html, m.open.endOffset, m.close.startOffset, `\n${content}\n`);

  const block = `<!-- hui:${marker} -->\n${content}\n<!-- /hui:${marker} -->`;
  if (marker === "faq") return `${html}\n\n${block}`;
  const first = (root.children ?? []).find(
    (n) => isElement(n) && (n.name === "p" || HEADING.test(n.name ?? "")) && n.sourceCodeLocation,
  );
  const at = first ? startIncludingOpener(first) : 0;
  return splice(html, at, at, `${block}\n\n`);
}

// ---------------------------------------------------------------- images

function findImage(html: string, src: string, baseUrl?: string): HNode | null {
  const imgs = elements(parse(html), "img").filter((n) => {
    const raw = n.attribs?.src;
    return raw !== undefined && urlMatches(raw, src, baseUrl);
  });
  const img = only(imgs);
  return img?.sourceCodeLocation?.startTag ? img : null;
}

/** `{ alt: null }` when the image has no alt attribute; null when not found exactly once. */
export function getImageAlt(html: string, src: string, baseUrl?: string): { alt: string | null } | null {
  const img = findImage(html, src, baseUrl);
  if (!img) return null;
  return { alt: img.attribs && "alt" in img.attribs ? img.attribs.alt : null };
}

export function setImageAlt(html: string, src: string, alt: string, baseUrl?: string): string | null {
  const img = findImage(html, src, baseUrl);
  if (!img) return null;
  const loc = img.sourceCodeLocation!;
  const attr = `alt="${escapeAttr(alt)}"`;
  const existing = loc.attrs?.alt;
  if (existing) return splice(html, existing.startOffset, existing.endOffset, attr);
  const at = loc.startTag!.startOffset + "<img".length;
  if (html.slice(at - 4, at).toLowerCase() !== "<img") return null;
  return splice(html, at, at, ` ${attr}`);
}

/**
 * Takes the image's `alt` attribute away (an undo back to "no alt attribute"; `alt=""` would
 * mark the image as decorative instead). The html as it is when there is none; null when the
 * image isn't there exactly once.
 */
export function removeImageAlt(html: string, src: string, baseUrl?: string): string | null {
  const img = findImage(html, src, baseUrl);
  if (!img) return null;
  const existing = img.sourceCodeLocation!.attrs?.alt;
  if (!existing) return html;
  let start = existing.startOffset;
  while (start > 0 && /\s/.test(html[start - 1])) start--;
  return splice(html, start, existing.endOffset, "");
}

// ---------------------------------------------------------------- links

function findLinks(root: HNode, href: string, baseUrl?: string): HNode[] {
  return elements(root, "a").filter((n) => {
    const raw = n.attribs?.href;
    return raw !== undefined && urlMatches(raw, href, baseUrl);
  });
}

/** Both tags explicitly written, so the link can be unwrapped by removing them. */
function hasBothTags(n: HNode): boolean {
  return Boolean(n.sourceCodeLocation?.startTag && n.sourceCodeLocation.endTag);
}

function removeTags(html: string, n: HNode): string {
  const { startTag, endTag } = n.sourceCodeLocation!;
  return (
    html.slice(0, startTag!.startOffset) +
    html.slice(startTag!.endOffset, endTag!.startOffset) +
    html.slice(endTag!.endOffset)
  );
}

/** The link as written and its text; null when not found exactly once. */
export function getLink(html: string, href: string, baseUrl?: string): { html: string; text: string } | null {
  const link = only(findLinks(parse(html), href, baseUrl));
  const loc = link?.sourceCodeLocation;
  if (!link || !loc) return null;
  return { html: html.slice(loc.startOffset, loc.endOffset), text: collapse(textOf(link)) };
}

/** Removes the `<a>` tags of the one link to `href`, keeping its inner HTML. */
export function unwrapLink(html: string, href: string, baseUrl?: string): string | null {
  const link = only(findLinks(parse(html), href, baseUrl));
  return link && hasBothTags(link) ? removeTags(html, link) : null;
}

// ---------------------------------------------------------------- phrases

function phraseRegex(phrase: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "gu");
}

/**
 * True when [index, end) sits inside shortcode brackets: after an unclosed `[`, or before a `]`
 * that comes ahead of any `[` (the shortcode may have opened in an earlier node). Conservative:
 * text like `[1]` elsewhere in the node is fine, the phrase inside one is not.
 */
function inShortcode(text: string, index: number, end: number): boolean {
  const open = text.lastIndexOf("[", index - 1) > text.lastIndexOf("]", index - 1);
  const nextClose = text.indexOf("]", end);
  const nextOpen = text.indexOf("[", end);
  return open || (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen));
}

const ENTITY = /&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);?/gi;

/** True when a character reference straddles the edge of [index, end). */
function cutsEntity(raw: string, index: number, end: number): boolean {
  return [...raw.matchAll(ENTITY)].some((m) => {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    return s < end && e > index && (s < index || e > end);
  });
}

/** A WordPress shortcode tag such as `[caption]`, `[/caption]` or `[gallery ids="1"]` (not `[1]`). */
const SHORTCODE = /\[\/?[a-z_][\w-]*(\s[^\]]*)?\/?\]/i;

/**
 * Matches of `re` in `text` that are linkable: none at all when the text node contains
 * shortcode syntax (attributes and shortcode bodies are not safe to wrap in `<a>`), and
 * never one inside `[`…`]` brackets.
 */
function linkableMatches(text: string, re: RegExp): { index: number; text: string }[] {
  if (SHORTCODE.test(text)) return [];
  return [...text.matchAll(re)]
    .map((m) => ({ index: m.index ?? 0, text: m[0] }))
    .filter((m) => !inShortcode(text, m.index, m.index + m.text.length));
}

/** Page chrome skipped when reading a live page's content. */
const CHROME = new Set(["nav", "header", "footer", "aside"]);

/** Text nodes outside links, headings, code and HUI blocks (and page chrome when asked). */
function eligibleTextNodes(root: HNode, ranges: [number, number][], skipChrome = false): HNode[] {
  const out: HNode[] = [];
  const visit = (n: HNode) => {
    for (const child of n.children ?? []) {
      if (child.type === "text") {
        const loc = child.sourceCodeLocation;
        if (loc && !inRanges(loc.startOffset, ranges)) out.push(child);
      } else if (
        isElement(child) &&
        !NON_TEXT.has(child.name ?? "") &&
        !(skipChrome && CHROME.has(child.name ?? ""))
      ) {
        visit(child);
      }
    }
  };
  visit(root);
  return out;
}

/** How often the phrase is linked to `href`, and how often it occurs as linkable text. */
export function phraseState(
  html: string,
  phrase: string,
  href: string,
  baseUrl?: string,
  opts: { skipChrome?: boolean } = {},
): { linked: number; unlinked: number } {
  const root = parse(html);
  const wanted = collapse(phrase);
  const linked = findLinks(root, href, baseUrl).filter((a) => collapse(textOf(a)) === wanted).length;
  const re = phraseRegex(phrase);
  const unlinked = eligibleTextNodes(root, huiRanges(root) ?? [], opts.skipChrome)
    .map((n) => linkableMatches(n.data ?? "", re).length)
    .reduce((a, b) => a + b, 0);
  return { linked, unlinked };
}

const SAFE_HREF = /^(https?:\/\/|\/(?![/\\]))/i;

/** Links the phrase when it occurs exactly once in linkable text (outside links, headings, HUI blocks). */
export function linkPhrase(html: string, phrase: string, href: string): string | null {
  if (phrase.trim() === "" || !SAFE_HREF.test(href)) return null;
  const root = parse(html);
  const ranges = huiRanges(root);
  if (!ranges) return null;
  const re = phraseRegex(phrase);
  const hits = eligibleTextNodes(root, ranges).flatMap((n) => linkableMatches(n.data ?? "", re).map(() => n));
  const node = only(hits);
  if (!node) return null;

  // Locate the phrase in the source text as written (plain or entity-escaped). Every raw
  // occurrence counts, so one inside a shortcode or cutting through an entity
  // (`&copy;` for "copy") makes the match ambiguous and the edit is refused.
  const loc = node.sourceCodeLocation!;
  const raw = html.slice(loc.startOffset, loc.endOffset);
  const variants = [...new Set([phrase, escapeHtml(phrase)])];
  const found = variants
    .flatMap((v) => [...raw.matchAll(phraseRegex(v))].map((m) => ({ index: m.index ?? 0, text: m[0] })))
    .filter((m) => !cutsEntity(raw, m.index, m.index + m.text.length));
  if (found.some((m) => inShortcode(raw, m.index, m.index + m.text.length))) return null;
  const match = only(found);
  if (!match) return null;
  const start = loc.startOffset + match.index;
  return splice(html, start, start + match.text.length, `<a href="${escapeAttr(href)}">${match.text}</a>`);
}

/** Undoes `linkPhrase`: unwraps the one link to `href` whose text is the phrase. */
export function unlinkPhrase(html: string, phrase: string, href: string, baseUrl?: string): string | null {
  const wanted = collapse(phrase);
  const links = findLinks(parse(html), href, baseUrl).filter((a) => collapse(textOf(a)) === wanted);
  const link = only(links);
  return link && hasBothTags(link) ? removeTags(html, link) : null;
}

// ---------------------------------------------------------------- sections

interface SectionSpan {
  start: number;
  end: number;
  level: number;
}

function findSection(html: string, heading: string): SectionSpan | null {
  const root = parse(html);
  const ranges = huiRanges(root);
  if (!ranges) return null;
  const wanted = collapse(heading);
  const matches = [...walk(root)].filter(
    (n) =>
      isElement(n) &&
      HEADING.test(n.name ?? "") &&
      collapse(textOf(n)) === wanted &&
      !inRanges(n.sourceCodeLocation?.startOffset ?? -1, ranges),
  );
  const h = only(matches);
  if (!h || h.parent !== root || !h.sourceCodeLocation?.endTag) return null;
  const level = Number(h.name!.slice(1));
  const siblings = root.children ?? [];
  const index = siblings.indexOf(h);

  // Start after the heading, and after its `<!-- /wp:heading -->` closer when present.
  let start = h.sourceCodeLocation.endOffset;
  let i = index + 1;
  while (i < siblings.length && isBlank(siblings[i])) i++;
  if (commentIs(siblings[i], WP_HEADING_CLOSER) && siblings[i].sourceCodeLocation) {
    start = siblings[i].sourceCodeLocation!.endOffset;
  }

  // End before the next same-or-higher heading (and its block opener) or a HUI marker.
  let end = html.length;
  for (let j = index + 1; j < siblings.length; j++) {
    const n = siblings[j];
    const tag = isElement(n) ? HEADING.exec(n.name ?? "") : null;
    if (tag && Number(tag[1]) <= level && n.sourceCodeLocation) {
      end = startIncludingOpener(n);
      break;
    }
    if (commentIs(n, /^\s*\/?hui:/) && n.sourceCodeLocation) {
      end = n.sourceCodeLocation.startOffset;
      break;
    }
  }
  return end >= start ? { start, end, level } : null;
}

/** The HTML under a top-level heading, up to the next heading of the same or higher level. */
export function getSection(html: string, heading: string): string | null {
  const s = findSection(html, heading);
  return s ? html.slice(s.start, s.end).trim() : null;
}

/**
 * Replaces a section's content, keeping the heading. Refuses new HTML that would add a
 * heading at the same or a higher level (it would split the section).
 */
export function replaceSection(html: string, heading: string, newHtml: string): string | null {
  const s = findSection(html, heading);
  if (!s) return null;
  const blockMode = usesBlocks(html);
  const content = prepareContent(newHtml, blockMode);
  if (content === null) return null;
  const tooHigh = [...walk(parse(content))].some((n) => {
    const tag = isElement(n) ? HEADING.exec(n.name ?? "") : null;
    return tag !== null && Number(tag[1]) <= s.level;
  });
  if (tooHigh) return null;
  const old = html.slice(s.start, s.end);
  const sep = blockMode ? "\n\n" : "\n";
  const lead = old.trim() === "" ? sep : (/^\s*/.exec(old)?.[0] ?? "");
  const trail = old.trim() === "" ? sep : (/\s*$/.exec(old)?.[0] ?? "");
  return splice(html, s.start, s.end, `${lead}${content}${trail}`);
}
