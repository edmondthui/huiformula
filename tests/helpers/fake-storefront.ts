import type { FetchLike } from "@/lib/crawl/safe-fetch";

/**
 * An in-memory Shopify storefront behind a `FetchLike`, password page included, modelled on
 * Shopify's standard theme form: while locked every page redirects to `/password`; a POST of
 * `form_type=storefront_password&utf8=✓&password=…` to `/password` answers 302 to `/` with the
 * storefront session cookie when the password is right, and 302 back to `/password` when not.
 * Only its own host is served; a request to any other host is recorded and answered 404.
 */
export interface FakeStorefrontCall {
  method: string;
  url: string;
  host: string;
  path: string;
  redirect: string | undefined;
  headers: Record<string, string>;
  body: string | undefined;
}

export interface FakeStorefront {
  host: string;
  origin: string;
  /** The storefront session cookie the right password earns (`name=value`). */
  cookie: string;
  store: {
    password: string;
    locked: boolean;
    /** Paths served as HTML once unlocked (or while not locked). */
    pages: Map<string, string>;
    robotsTxt: string;
    /**
     * How a wrong password is answered: Shopify's 302 back to /password, the page itself, or the
     * page itself with the theme's hCaptcha-protected newsletter form on it.
     */
    wrongAnswer: "redirect" | "page" | "page_with_newsletter";
    /**
     * Which password form the theme renders. `legacy`: hidden `form_type=storefront_password` and
     * `utf8`. `token` (seen live on the dev store's default theme, 2026-12-16): only a hidden
     * per-session `authenticity_token` and `password`; GET /password sets the session cookies the
     * POST must carry with that token, and a wrong password re-renders the form with 200. The right
     * one answers 302 to `/` with no Set-Cookie (seen live, 2026-12-19): Shopify opens the session
     * the visitor already has.
     */
    theme: "legacy" | "token";
    /** Shopify answering the form with a challenge (CAPTCHA) instead. */
    challenge: boolean;
    /** Every request throws, as a network failure does. */
    down: boolean;
    /** Every request is answered 503. */
    serverError: boolean;
  };
  calls: FakeStorefrontCall[];
  fetch: FetchLike;
}

const html = (title: string, links: string[] = []) =>
  `<html><head><title>${title}</title><meta name="description" content="${title} — a page of the test storefront with enough words for a description."></head><body><h1>${title}</h1>${links
    .map((l) => `<a href="${l}">link</a>`)
    .join("")}</body></html>`;

const PASSWORD_FORM = `<form method="post" action="/password"><input type="hidden" name="form_type" value="storefront_password"><input type="hidden" name="utf8" value="✓"><input type="password" name="password"></form>`;
const PASSWORD_PAGE = `<html><head><title>Opening soon</title></head><body>${PASSWORD_FORM}</body></html>`;
/** The dev store's default theme, markup as observed live (Task 9). */
const tokenForm = (token: string) =>
  `<form action="/password" accept-charset="UTF-8" data-remote="true" method="post">\n  <input type="hidden" name="authenticity_token" value="${token}" />\n  <input type="password" class="form-input " id="password" name="password" autocomplete="nope">\n</form>`;
const tokenPage = (token: string) => `<html><head><title>Opening soon</title></head><body>${tokenForm(token)}</body></html>`;
/** Cookies the dev store sets on GET /password. */
const TOKEN_THEME_COOKIES = ["_shopify_analytics", "_shopify_cmp", "_shopify_essential", "_shopify_marketing", "cart_currency", "localization"];
/** Many themes put a newsletter signup on the password page; Shopify guards it with hCaptcha. */
const PASSWORD_PAGE_WITH_NEWSLETTER = `<html><head><title>Opening soon</title><script src="https://hcaptcha.com/1/api.js"></script></head><body><form method="post" action="/contact#newsletter"><input type="hidden" name="form_type" value="customer"><input type="email" name="contact[email]"><div class="h-captcha" data-sitekey="x"></div></form>${PASSWORD_FORM}<p class="form-message">Incorrect password.</p></body></html>`;

export function fakeStorefront(opts: { host?: string; password?: string } = {}): FakeStorefront {
  const host = opts.host ?? "teddy-shop.com";
  const origin = `https://${host}`;
  const cookie = "storefront_digest=d1g3st0fth3st0r3fr0nt";
  const store: FakeStorefront["store"] = {
    password: opts.password ?? "open sesame 1",
    locked: true,
    pages: new Map([
      ["/", html("Home", ["/products/bear", "/collections/toys"])],
      ["/products/bear", html("Bear", ["/"])],
      ["/collections/toys", html("Toys", ["/products/bear"])],
    ]),
    robotsTxt: "User-agent: *\nDisallow: /admin\nDisallow: /cart\n",
    wrongAnswer: "redirect",
    theme: "legacy",
    challenge: false,
    down: false,
    serverError: false,
  };
  const calls: FakeStorefrontCall[] = [];
  /** Token theme: the token issued with each `_shopify_essential` session value. */
  const sessions = new Map<string, string>();
  /** Token theme: the sessions the right password opened. */
  const opened = new Set<string>();
  let issued = 0;

  const reply = (status: number, body: string | null, headers: [string, string][] = []) =>
    new Response(body, { status, headers: [["content-type", "text/html; charset=utf-8"], ...headers] });
  const to = (location: string, headers: [string, string][] = []) => reply(302, null, [["location", location], ...headers]);

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    calls.push({ method, url, host: u.host, path: u.pathname, redirect: init?.redirect, headers: { ...init?.headers }, body: init?.body });
    if (store.down) throw new TypeError("fetch failed");
    if (u.host !== host || u.protocol !== "https:") return reply(404, "not here");
    if (store.serverError) return reply(503, "unavailable");

    const sent = Object.entries(init?.headers ?? {}).find(([k]) => k.toLowerCase() === "cookie")?.[1] ?? "";
    const sentPairs = sent.split(/;\s*/);
    const session = sentPairs.find((p) => p.startsWith("_shopify_essential="))?.slice("_shopify_essential=".length) ?? null;
    const unlocked = !store.locked || sentPairs.includes(cookie) || (session !== null && opened.has(session));

    if (u.pathname === "/password" && method === "POST") {
      if (store.challenge) return to(`${origin}/challenge`, [["set-cookie", "_challenge=1; path=/"]]);
      const form = new URLSearchParams(init?.body ?? "");
      if (store.theme === "token") {
        // The token must be the one issued with this session's cookie, and no legacy field is expected.
        const token = form.get("authenticity_token");
        const valid = session !== null && token !== null && sessions.get(session) === token;
        if (valid && form.get("password") === store.password) {
          opened.add(session);
          return to(`${origin}/`);
        }
        return reply(200, tokenPage(session && sessions.has(session) ? sessions.get(session)! : "t0k3n-unknown"));
      }
      const right = form.get("form_type") === "storefront_password" && form.get("password") === store.password;
      if (right) return to(`${origin}/`, [["set-cookie", `${cookie}; path=/; secure; HttpOnly; SameSite=Lax`]]);
      if (store.wrongAnswer === "redirect") return to(`${origin}/password`);
      return reply(200, store.wrongAnswer === "page" ? PASSWORD_PAGE : PASSWORD_PAGE_WITH_NEWSLETTER);
    }
    if (u.pathname === "/robots.txt") return reply(200, store.robotsTxt, [["content-type", "text/plain"]]);
    if (u.pathname === "/password") {
      if (store.theme === "legacy") return reply(200, PASSWORD_PAGE);
      issued += 1;
      const id = `sess${issued}`;
      const token = `t0k3n-${issued}-per-session`;
      sessions.set(id, token);
      const set = TOKEN_THEME_COOKIES.map((name): [string, string] => ["set-cookie", `${name}=${name === "_shopify_essential" ? id : "1"}; path=/; secure; SameSite=Lax`]);
      return reply(200, tokenPage(token), set);
    }
    if (store.locked && !unlocked) return to(`${origin}/password`);
    const page = store.pages.get(u.pathname);
    return page === undefined ? reply(404, html("Not found")) : reply(200, page);
  };

  return { host, origin, cookie, store, calls, fetch };
}
