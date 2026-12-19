import * as cheerio from "cheerio";
import { eq } from "drizzle-orm";
import { isShopDomain } from "@/lib/connectors/shopify-oauth";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, siteSettings } from "@/lib/db/schema";
import { DEFAULT_UA, type CrawlOptions, type CrawlResult, type crawlSite } from "./crawler";
import { readBody } from "./read-body";
import { safeFetch, type FetchLike } from "./safe-fetch";
import { asciiHostName, normalizeInputUrl } from "./url";

/** The run's notice when a Shopify storefront is behind a password HUI doesn't have (or that stopped working). */
export const STOREFRONT_LOCKED_MESSAGE =
  "This store's storefront is behind a password. Enter the storefront password (Shopify admin → Online Store → Preferences) so HUI can read your pages.";

const UNLOCK_TIMEOUT_MS = 20_000;
const MAX_PAGE_BYTES = 200_000;
/** Signs of a CAPTCHA or bot challenge in place of the password form. HUI never tries to get past one. */
const CHALLENGE_MARKERS = ["/challenge", "g-recaptcha", "h-captcha", "hcaptcha", "cf-chl", "challenge-platform"];

export type UnlockResult = { ok: true; cookie: string } | { ok: false; reason: "wrong_password" | "not_protected" | "error" };

const pathOf = (url: string): string | null => {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
};

/** True when `finalUrl` is the storefront's password page (`/password`): the crawl's start URL ended on the gate. */
export function isStorefrontGate(finalUrl: string): boolean {
  const path = pathOf(finalUrl);
  return path !== null && path.replace(/\/+$/, "") === "/password";
}

/** A Set-Cookie line that deletes its cookie: an empty value, `Max-Age` of zero or less, or an `Expires` already past. */
function deletes(value: string, attributes: string[], now: number): boolean {
  if (value === "") return true;
  for (const attr of attributes) {
    const eq = attr.indexOf("=");
    const name = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
    const v = eq < 0 ? "" : attr.slice(eq + 1).trim();
    if (name === "max-age" && /^-?\d+$/.test(v) && Number(v) <= 0) return true;
    if (name === "expires") {
      const at = Date.parse(v);
      if (!Number.isNaN(at) && at <= now) return true;
    }
  }
  return false;
}

/** `name=value` of each Set-Cookie of a reply (attributes dropped); null for a cookie the reply deletes. */
function cookiePairs(res: Response, now = Date.now()): Map<string, string | null> {
  const pairs = new Map<string, string | null>();
  for (const line of res.headers.getSetCookie()) {
    const [first, ...attributes] = line.split(";");
    const pair = first!.trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const value = pair.slice(eq + 1);
    pairs.set(pair.slice(0, eq), deletes(value, attributes, now) ? null : value);
  }
  return pairs;
}

/** Applies a reply's cookies to the jar: set what it sets, drop what it deletes. */
function merge(jar: Map<string, string>, from: Map<string, string | null>): void {
  for (const [k, v] of from) {
    if (v === null) jar.delete(k);
    else jar.set(k, v);
  }
}

/** The standard theme's fields, sent when the password page shows no form HUI can read. */
const STANDARD_FIELDS: [string, string][] = [
  ["form_type", "storefront_password"],
  ["utf8", "✓"],
];

/**
 * The storefront password form on a page: a form with an `input[name=password]` that either posts
 * to `/password` on this origin or carries `form_type=storefront_password`. Themes differ: the
 * standard one has hidden `form_type` and `utf8`; the dev store's default theme (seen live,
 * 2026-12-16) has only a hidden per-session `authenticity_token`. `hidden` is every named hidden
 * input as the page gives it, in order. `challenged`: a CAPTCHA or challenge inside the form
 * itself (HUI can't tell a wrong password from a challenge it won't solve). A challenge elsewhere
 * on the page, such as a theme's hCaptcha newsletter signup, doesn't count. Null: no such form.
 */
function findPasswordForm(html: string, base: string): { hidden: [string, string][]; challenged: boolean } | null {
  const $ = cheerio.load(html);
  const el = $("form")
    .toArray()
    .find((form) => {
      const f = $(form);
      if (f.find('input[name="password"]').length === 0) return false;
      if (f.find('input[name="form_type"][value="storefront_password"]').length > 0) return true;
      try {
        const action = new URL(f.attr("action") ?? "", `${base}/password`);
        return action.origin === base && action.pathname.replace(/\/+$/, "") === "/password";
      } catch {
        return false;
      }
    });
  if (!el) return null;
  const hidden = $(el)
    .find('input[type="hidden"][name]')
    .toArray()
    .map((i): [string, string] => [$(i).attr("name")!, $(i).attr("value") ?? ""]);
  const inside = $.html(el).toLowerCase();
  return { hidden, challenged: CHALLENGE_MARKERS.some((m) => inside.includes(m)) };
}

const hasChallenge = (html: string) => {
  const lower = html.toLowerCase();
  return CHALLENGE_MARKERS.some((m) => lower.includes(m));
};

const cookieHeader = (pairs: Map<string, string>) => [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");

/** Where a redirect points, resolved against `base`; null when it has none or it can't be read. */
function locationOf(res: Response, base: string): URL | null {
  const location = res.headers.get("location");
  if (!location) return null;
  try {
    return new URL(location, base);
  } catch {
    return null;
  }
}

/** True when the reply to `/` is the store: a page, or a redirect on the same origin that isn't the gate or a challenge. */
function opensStore(res: Response, base: string): boolean {
  if (res.status >= 200 && res.status < 300) return true;
  if (res.status < 300 || res.status >= 400) return false;
  const next = locationOf(res, `${base}/`);
  if (!next || next.origin !== base || isStorefrontGate(next.href)) return false;
  return !CHALLENGE_MARKERS.some((m) => next.pathname.toLowerCase().startsWith(m));
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // already consumed
  }
}

/**
 * Opens a password-protected Shopify storefront the way a visitor does, and returns the `Cookie`
 * header value that carries the storefront session.
 *
 * After `/` redirects to the gate, `GET /password` is read as a visitor's browser would: its
 * cookies are kept and its password form found (`findPasswordForm`). The form goes back as a
 * POST to `<origin>/password`, `application/x-www-form-urlencoded`, with every hidden input of
 * that form as the page gave it (a per-session `authenticity_token`, or the standard theme's
 * `form_type` and `utf8`) plus `password`, and every cookie set so far. A page with no form HUI
 * can read gets the standard theme's fields; one whose form carries a challenge is `error`, and
 * no password is sent. Redirects are never followed. `not_protected`: a plain GET of `/` doesn't
 * redirect to `/password`. `wrong_password`: the reply comes back to `/password` (a redirect to
 * it, or the page again: one that still holds the password form is the gate, even with a theme's
 * hCaptcha-guarded newsletter form on it; a password form that itself carries a challenge is
 * `error`). `ok`: a redirect that leaves `/password` on the same
 * origin and either sets a cookie or, when it sets none (the dev store's theme, seen live
 * 2026-12-19: Shopify opens the session the visitor already has), is followed by a `GET /` with
 * the cookies so far that shows the store. Anything else (network, 5xx, timeout, a CAPTCHA or
 * challenge in place of the form) is `error`: HUI never tries to solve or get round a challenge.
 * Cookies a reply deletes are dropped from what goes back.
 *
 * Requests go to `origin` only (the store's storefront origin, through `safeFetch`). The password
 * and the form's token are never logged, put in a URL or in anything returned, and nothing here
 * throws.
 */
export async function unlockStorefront(origin: string, password: string, fetch: FetchLike = safeFetch): Promise<UnlockResult> {
  const base = new URL(origin).origin;
  const request = (path: string, init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string } = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(UNLOCK_TIMEOUT_MS),
      headers: { "User-Agent": DEFAULT_UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", ...init.headers },
    });
  try {
    const probe = await request("/");
    await discard(probe);
    if (probe.status >= 400) return { ok: false, reason: "error" };
    const gate = probe.status >= 300 && probe.status < 400 ? locationOf(probe, `${base}/`) : null;
    if (!gate || gate.origin !== base || !isStorefrontGate(gate.href)) return { ok: false, reason: "not_protected" };

    // Cookies Shopify set on the way in go back with the form, as a browser would send them.
    const jar = new Map<string, string>();
    merge(jar, cookiePairs(probe));
    const page = await request("/password", jar.size > 0 ? { headers: { Cookie: cookieHeader(jar) } } : {});
    if (page.status < 200 || page.status >= 300) {
      await discard(page);
      return { ok: false, reason: "error" };
    }
    merge(jar, cookiePairs(page));
    const { text: gateHtml } = await readBody(page, MAX_PAGE_BYTES);
    const found = findPasswordForm(gateHtml, base);
    if (found?.challenged || (!found && hasChallenge(gateHtml))) return { ok: false, reason: "error" };
    const fields = new URLSearchParams(found ? found.hidden : STANDARD_FIELDS);
    fields.delete("password");
    fields.append("password", password);
    const body = fields.toString();
    const res = await request("/password", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(jar.size > 0 ? { Cookie: cookieHeader(jar) } : {}) },
      body,
    });

    if (res.status >= 200 && res.status < 300) {
      const { text } = await readBody(res, MAX_PAGE_BYTES);
      const form = findPasswordForm(text, base);
      if (form) return { ok: false, reason: form.challenged ? "error" : "wrong_password" };
      return { ok: false, reason: hasChallenge(text) ? "error" : "wrong_password" };
    }
    await discard(res);
    if (res.status < 300 || res.status >= 400) return { ok: false, reason: "error" };
    const next = locationOf(res, `${base}/password`);
    if (!next || next.origin !== base) return { ok: false, reason: "error" };
    if (isStorefrontGate(next.href)) return { ok: false, reason: "wrong_password" };
    if (CHALLENGE_MARKERS.some((m) => next.pathname.toLowerCase().startsWith(m))) return { ok: false, reason: "error" };
    const earned = cookiePairs(res);
    merge(jar, earned);
    if (![...earned.values()].some((v) => v !== null)) {
      // No new cookie: Shopify may have opened the session HUI already has, so ask for `/` with it.
      if (jar.size === 0) return { ok: false, reason: "error" };
      const home = await request("/", { headers: { Cookie: cookieHeader(jar) } });
      await discard(home);
      if (!opensStore(home, base)) return { ok: false, reason: "error" };
      merge(jar, cookiePairs(home));
    }
    return { ok: true, cookie: cookieHeader(jar) };
  } catch {
    return { ok: false, reason: "error" };
  }
}

/**
 * The storefront origin of the Shopify store a site is linked to (working or broken, not
 * disconnected): `https://<primary host>` (in its ASCII form, so an internationalised domain is
 * its `xn--` name), or `https://<shop>.myshopify.com` when the store has no usable primary host on
 * record. Null for a site without a live Shopify link. A link in `error` counts: its Admin API
 * token was rejected, but the storefront and its password don't depend on that token.
 */
export async function storefrontOrigin(db: Db, siteId: string): Promise<{ origin: string; shopDomain: string } | null> {
  const [row] = await db
    .select({ platform: connections.platform, status: connections.status, shopDomain: connections.shopDomain, primaryHost: shopifyInstallations.shopPrimaryHost })
    .from(connections)
    .leftJoin(shopifyInstallations, eq(shopifyInstallations.shopDomain, connections.shopDomain))
    .where(eq(connections.siteId, siteId));
  if (!row || row.platform !== "shopify" || row.status === "disconnected" || !row.shopDomain || !isShopDomain(row.shopDomain)) return null;
  const host = (row.primaryHost ? asciiHostName(row.primaryHost) : null) ?? row.shopDomain.toLowerCase();
  return { origin: `https://${host}`, shopDomain: row.shopDomain };
}

/** True when the crawl's start URL ended on the storefront's password page (or was refused on the way to it). */
function landedOnGate(crawl: CrawlResult): boolean {
  const start = crawl.pages.find((p) => p.url === crawl.startUrl || p.redirectChain[0] === crawl.startUrl);
  if (start) return isStorefrontGate(start.url);
  return crawl.skipped.some((s) => s.reason === "robots" && isStorefrontGate(s.url));
}

/** A crawl that read nothing: what a run records when it could not read the storefront. */
function nothingRead(startUrl: string, from?: CrawlResult): CrawlResult {
  const { startUrl: start, origin } = normalizeInputUrl(startUrl);
  return {
    startUrl: from?.startUrl ?? start,
    origin: from?.origin ?? origin,
    pages: [],
    robotsTxt: from?.robotsTxt ?? { found: false, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: false, urls: [], errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: null,
    stats: from?.stats ?? { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
  };
}

export interface StorefrontCrawl {
  crawl: CrawlResult;
  /** The storefront is behind a password HUI doesn't have, or the stored one stopped working: record STOREFRONT_LOCKED_MESSAGE. */
  locked: boolean;
}

/**
 * A run's crawl of a site. A site without a live Shopify link is crawled exactly as before. For a
 * Shopify store: with a stored storefront password, the storefront is unlocked once for the run
 * and crawled from the store's own storefront origin with the session cookie, which goes to that
 * exact origin only (`sameOriginHeaders`). Without one, or when the stored one no longer opens it,
 * a start URL that lands on `/password` makes the run `locked` with nothing read. A storefront
 * that can't be reached while unlocking reads nothing, like a failed crawl. robots.txt rules are
 * the crawler's, unchanged.
 */
export async function crawlStorefront(
  db: Db,
  site: { id: string; url: string },
  opts: CrawlOptions,
  crawl: typeof crawlSite,
  fetch: FetchLike = safeFetch,
): Promise<StorefrontCrawl> {
  const store = await storefrontOrigin(db, site.id);
  if (!store) return { crawl: await crawl(site.url, opts), locked: false };

  const guarded = async (url: string, o: CrawlOptions): Promise<StorefrontCrawl> => {
    const result = await crawl(url, o);
    if (landedOnGate(result)) return { crawl: nothingRead(url, result), locked: true };
    // A page reached without the cookie (another host's link redirected back) is the gate, not the store's page.
    return { crawl: { ...result, pages: result.pages.filter((p) => !isStorefrontGate(p.url)) }, locked: false };
  };

  const password = await storedPassword(db, site.id, store.shopDomain);
  if (password === null) return guarded(site.url, opts);

  const unlock = await unlockStorefront(store.origin, password, fetch);
  if (unlock.ok) {
    const { pathname, search } = new URL(normalizeInputUrl(site.url).startUrl);
    return guarded(`${store.origin}${pathname}${search}`, { ...opts, sameOriginHeaders: { Cookie: unlock.cookie } });
  }
  if (unlock.reason === "not_protected") return guarded(site.url, opts);
  if (unlock.reason === "wrong_password") return { crawl: nothingRead(site.url), locked: true };
  return { crawl: nothingRead(site.url), locked: false };
}

/** The site's storefront password, or null when none is stored (or it can't be read). Never logged. */
async function storedPassword(db: Db, siteId: string, shopDomain: string): Promise<string | null> {
  const [row] = await db.select({ enc: siteSettings.storefrontPasswordEnc }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
  if (!row?.enc) return null;
  try {
    return decryptSecret(row.enc, SECRET_CONTEXT.storefrontPassword(siteId));
  } catch (err) {
    console.error("storefront password unreadable:", err instanceof Error ? err.name : "unknown error", shopDomain);
    return null;
  }
}
