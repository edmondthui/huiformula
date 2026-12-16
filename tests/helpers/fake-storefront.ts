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
    challenge: false,
    down: false,
    serverError: false,
  };
  const calls: FakeStorefrontCall[] = [];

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
    const unlocked = !store.locked || sent.split(/;\s*/).includes(cookie);

    if (u.pathname === "/password" && method === "POST") {
      if (store.challenge) return to(`${origin}/challenge`, [["set-cookie", "_challenge=1; path=/"]]);
      const form = new URLSearchParams(init?.body ?? "");
      const right = form.get("form_type") === "storefront_password" && form.get("password") === store.password;
      if (right) return to(`${origin}/`, [["set-cookie", `${cookie}; path=/; secure; HttpOnly; SameSite=Lax`]]);
      if (store.wrongAnswer === "redirect") return to(`${origin}/password`);
      return reply(200, store.wrongAnswer === "page" ? PASSWORD_PAGE : PASSWORD_PAGE_WITH_NEWSLETTER);
    }
    if (u.pathname === "/robots.txt") return reply(200, store.robotsTxt, [["content-type", "text/plain"]]);
    if (u.pathname === "/password") return reply(200, PASSWORD_PAGE);
    if (store.locked && !unlocked) return to(`${origin}/password`);
    const page = store.pages.get(u.pathname);
    return page === undefined ? reply(404, html("Not found")) : reply(200, page);
  };

  return { host, origin, cookie, store, calls, fetch };
}
