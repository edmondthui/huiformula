import { extractPage } from "./extract";
import { allowAllRobots, parseRobots, type RobotsRules } from "./robots";
import { createSafeFetch, safeFetch, type FetchLike } from "./safe-fetch";
import { loadSitemaps } from "./sitemap";
import type { PageSnapshot } from "./types";
import { canonicalizeLink, isSameSite, normalizeInputUrl } from "./url";

export type { FetchLike };
export { createSafeFetch, safeFetch };

export interface CrawlOptions {
  maxPages: number;
  concurrency?: number;
  delayMs?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  fetchImpl?: FetchLike;
  userAgent?: string;
  /** Stored pages keyed by canonical URL. Consulted only when `conditional` is true. */
  previous?: ReadonlyMap<string, PreviousPage>;
  /** Send If-None-Match / If-Modified-Since for URLs found in `previous`. Default false. */
  conditional?: boolean;
}

export interface PreviousPage {
  etag: string | null;
  lastModified: string | null;
  snapshot: PageSnapshot;
}

export type SkipReason = "robots" | "non_html" | "too_large" | "off_site" | "cap" | "error";

export interface CrawlResult {
  startUrl: string;
  origin: string;
  pages: PageSnapshot[];
  robotsTxt: { found: boolean; raw: string | null; blocksAll: boolean; blockedAiCrawlers: string[] };
  sitemap: { found: boolean; urls: string[]; errors: string[] };
  llmsTxt: { found: boolean };
  skipped: { url: string; reason: SkipReason; detail?: string }[];
  blocked: boolean;
  httpsRedirect: boolean | null;
  /** fetches: page requests that got a response; notModified: those answered 304; bytes: page body bytes downloaded. */
  stats: { fetches: number; notModified: number; bytes: number };
  /** Validators from the response headers of each 2xx page fetched, keyed by final URL. */
  validators: Map<string, { etag: string | null; lastModified: string | null }>;
  /** URLs whose snapshot was reused from `previous` because of a 304. */
  reused: Set<string>;
}

const DEFAULT_UA = "HUIbot/1.0 (+https://huiformula.com/bot)";
const SITEMAP_MAX_BYTES = 2_000_000;
const CHALLENGE_MARKERS = ["cf-chl", "challenge-platform"];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : "request failed");
const isHtmlType = (ct: string | null) => ct === null || /\b(text\/html|application\/xhtml\+xml)\b/i.test(ct);

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // body already consumed or errored; nothing to release
  }
}

function decoderFor(contentType: string | null): TextDecoder {
  const charset = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? "")?.[1];
  if (charset) {
    try {
      return new TextDecoder(charset);
    } catch {
      // unsupported label: fall through to utf-8
    }
  }
  return new TextDecoder("utf-8");
}

/** Reads at most maxBytes of the body, cancelling the stream if there is more. */
async function readBody(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean; bytes: number }> {
  const decoder = decoderFor(res.headers.get("content-type"));
  if (!res.body) return { text: "", truncated: false, bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  return { text: decoder.decode(buf), truncated, bytes: total };
}

type Hop =
  | { kind: "response"; res: Response; url: string; chain: string[] }
  | { kind: "off_site"; target: string }
  | { kind: "error"; detail: string };

export async function crawlSite(startUrl: string, opts: CrawlOptions): Promise<CrawlResult> {
  const { startUrl: start, origin } = normalizeInputUrl(startUrl);
  const maxPages = Math.max(0, opts.maxPages);
  const concurrency = Math.max(1, opts.concurrency ?? 5);
  const delayMs = opts.delayMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 5_000_000;
  const userAgent = opts.userAgent ?? DEFAULT_UA;
  const fetchImpl = opts.fetchImpl ?? safeFetch;

  // Per-host politeness: requests to one host form a chain. Each waits until the previous
  // request's ACTUAL start + delayMs (a late timer cannot squeeze two requests together),
  // then records its own start for the next one.
  const lastStart = new Map<string, Promise<number>>();
  async function throttle(url: string): Promise<void> {
    if (delayMs <= 0) return;
    const host = new URL(url).host.toLowerCase();
    const previous = lastStart.get(host);
    let started!: (at: number) => void;
    lastStart.set(host, new Promise<number>((resolve) => (started = resolve)));
    if (previous !== undefined) {
      const earliest = (await previous) + delayMs;
      // Timers may fire a little early: loop until the wall clock really reached the slot.
      for (let wait = earliest - Date.now(); wait > 0; wait = earliest - Date.now()) await sleep(wait);
    }
    started(Date.now());
  }

  async function request(url: string, extraHeaders?: Record<string, string>): Promise<Response> {
    await throttle(url);
    return fetchImpl(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": userAgent, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5", ...extraHeaders },
    });
  }

  /** Fetches url following same-site redirects manually (each hop goes through fetchImpl). */
  async function fetchFollowing(
    url: string,
    allowed: (u: string) => boolean = () => true,
    headersFor?: (u: string) => Record<string, string> | undefined,
  ): Promise<Hop | { kind: "robots"; url: string }> {
    const chain: string[] = [];
    let current = url;
    for (;;) {
      let res: Response;
      try {
        res = await request(current, headersFor?.(current));
      } catch (e) {
        return { kind: "error", detail: errMsg(e) };
      }
      if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
        await discard(res);
        if (chain.length >= maxRedirects) return { kind: "error", detail: `too many redirects (max ${maxRedirects})` };
        const next = canonicalizeLink(res.headers.get("location") ?? "", current);
        if (next === null) return { kind: "error", detail: "invalid redirect location" };
        if (!isSameSite(next, origin)) return { kind: "off_site", target: next };
        if (!allowed(next)) return { kind: "robots", url: next };
        chain.push(current);
        current = next;
        continue;
      }
      return { kind: "response", res, url: current, chain };
    }
  }

  async function fetchText(url: string, cap = maxBytes): Promise<string> {
    const hop = await fetchFollowing(url);
    if (hop.kind === "off_site") throw new Error("redirected off-site");
    if (hop.kind === "error") throw new Error(hop.detail);
    if (hop.kind !== "response") throw new Error("not allowed");
    if (hop.res.status < 200 || hop.res.status >= 300) {
      await discard(hop.res);
      throw new Error(`HTTP ${hop.res.status}`);
    }
    return (await readBody(hop.res, cap)).text;
  }

  const conditional = opts.conditional === true;
  const previous = opts.previous;
  const stats = { fetches: 0, notModified: 0, bytes: 0 };
  const validators: CrawlResult["validators"] = new Map();
  const reused = new Set<string>();
  const validatorHeaders = (url: string): Record<string, string> | undefined => {
    if (!conditional || !previous) return undefined;
    const prev = previous.get(url);
    if (!prev) return undefined;
    const h: Record<string, string> = {};
    if (prev.etag) h["If-None-Match"] = prev.etag;
    if (prev.lastModified) h["If-Modified-Since"] = prev.lastModified;
    return Object.keys(h).length > 0 ? h : undefined;
  };

  const skipped: CrawlResult["skipped"] = [];
  const pages: PageSnapshot[] = [];
  const observed: { status: number; challenge: boolean }[] = [];

  // robots.txt
  let robots: RobotsRules = allowAllRobots;
  const robotsTxt: CrawlResult["robotsTxt"] = { found: false, raw: null, blocksAll: false, blockedAiCrawlers: [] };
  try {
    const raw = await fetchText(`${origin}/robots.txt`);
    robots = parseRobots(origin, raw, userAgent);
    Object.assign(robotsTxt, { found: true, raw, blocksAll: robots.blocksAll, blockedAiCrawlers: robots.blockedAiCrawlers });
  } catch {
    // non-2xx or network error: no rules, everything allowed
  }

  // llms.txt: a 2xx that is not an HTML soft-404
  let llmsFound = false;
  {
    const hop = await fetchFollowing(`${origin}/llms.txt`);
    if (hop.kind === "response") {
      llmsFound = hop.res.status >= 200 && hop.res.status < 300 && !/text\/html/i.test(hop.res.headers.get("content-type") ?? "");
      await discard(hop.res);
    }
  }

  // sitemaps
  const sitemapRoots = robots.sitemaps.length > 0 ? robots.sitemaps : [`${origin}/sitemap.xml`];
  const sitemap = await loadSitemaps(sitemapRoots, (u) => fetchText(u, Math.min(maxBytes, SITEMAP_MAX_BYTES)), (u) => isSameSite(u, origin));

  // https redirect probe
  let httpsRedirect: boolean | null = null;
  try {
    const probe = `http://${new URL(origin).host}/`;
    const res = await request(probe);
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      const target = canonicalizeLink(location, probe);
      httpsRedirect = target !== null && target.startsWith("https://") && isSameSite(target, origin) ? true : null;
    } else if (res.status >= 200 && res.status < 300) {
      httpsRedirect = false;
    }
    await discard(res);
  } catch {
    httpsRedirect = null;
  }

  // page crawl
  const queue: string[] = [];
  const seen = new Set<string>();
  const enqueue = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url);
      queue.push(url);
    }
  };
  enqueue(start);
  for (const u of sitemap.urls) enqueue(u);

  async function crawlOne(url: string): Promise<void> {
    const hop = await fetchFollowing(url, robots.isAllowed, validatorHeaders);
    if (hop.kind === "error") return void skipped.push({ url, reason: "error", detail: hop.detail });
    if (hop.kind === "off_site") return void skipped.push({ url, reason: "off_site", detail: hop.target });
    if (hop.kind === "robots") return void skipped.push({ url: hop.url, reason: "robots" });

    const { res, url: finalUrl, chain } = hop;
    if (finalUrl !== url) {
      if (seen.has(finalUrl)) {
        await discard(res);
        return;
      }
      seen.add(finalUrl);
    }
    stats.fetches++;
    if (res.status === 304) {
      await discard(res);
      const prev = conditional ? previous?.get(finalUrl) : undefined;
      if (!prev) return void skipped.push({ url: finalUrl, reason: "error", detail: "unexpected 304 Not Modified" });
      stats.notModified++;
      reused.add(finalUrl);
      pages.push(prev.snapshot);
      for (const link of prev.snapshot.internalLinks) if (isSameSite(link, origin)) enqueue(link);
      return;
    }
    const contentType = res.headers.get("content-type");
    if (!isHtmlType(contentType)) {
      observed.push({ status: res.status, challenge: false });
      await discard(res);
      return void skipped.push({ url: finalUrl, reason: "non_html", detail: contentType ?? undefined });
    }
    let body: { text: string; truncated: boolean; bytes: number };
    try {
      body = await readBody(res, maxBytes);
    } catch (e) {
      return void skipped.push({ url: finalUrl, reason: "error", detail: errMsg(e) });
    }
    stats.bytes += body.bytes;
    if (res.status >= 200 && res.status < 300) {
      validators.set(finalUrl, { etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified") });
    }
    const lower = body.text.toLowerCase();
    observed.push({ status: res.status, challenge: CHALLENGE_MARKERS.some((m) => lower.includes(m)) });

    const page = extractPage(
      {
        url: finalUrl,
        status: res.status,
        redirectChain: chain,
        contentType,
        xRobotsTag: res.headers.get("x-robots-tag"),
        html: body.text,
        truncated: body.truncated,
      },
      origin,
    );
    pages.push(page);
    if (body.truncated) skipped.push({ url: finalUrl, reason: "too_large", detail: `body exceeded ${maxBytes} bytes` });
    for (const link of page.internalLinks) if (isSameSite(link, origin)) enqueue(link);
  }

  await new Promise<void>((resolve) => {
    let active = 0;
    let started = 0;
    const pump = () => {
      while (active < concurrency && started < maxPages && queue.length > 0) {
        const url = queue.shift()!;
        if (!robots.isAllowed(url)) {
          skipped.push({ url, reason: "robots" });
          continue;
        }
        started++;
        active++;
        crawlOne(url)
          .catch((e: unknown) => skipped.push({ url, reason: "error", detail: errMsg(e) }))
          .finally(() => {
            active--;
            pump();
          });
      }
      if (active === 0 && (queue.length === 0 || started >= maxPages)) resolve();
    };
    pump();
  });
  for (const url of queue) skipped.push({ url, reason: "cap" });

  const anyOk = observed.some((o) => o.status >= 200 && o.status < 300);
  const blocked = !anyOk && observed.some((o) => [403, 429, 503].includes(o.status) || o.challenge);

  return {
    startUrl: start,
    origin,
    pages,
    robotsTxt,
    sitemap,
    llmsTxt: { found: llmsFound },
    skipped,
    blocked,
    httpsRedirect,
    stats,
    validators,
    reused,
  };
}
