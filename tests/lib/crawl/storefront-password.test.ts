import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { executeAudit, NO_PAGES_REASON, type AuditDeps } from "@/lib/audit/pipeline";
import { crawlSite, type CrawlOptions } from "@/lib/crawl/crawler";
import { isStorefrontGate, STOREFRONT_LOCKED_MESSAGE, unlockStorefront } from "@/lib/crawl/storefront-password";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { executeDailyRun, SITE_UNREACHABLE_REASON, type DailyDeps } from "@/lib/daily/pipeline";
import type { DailyReadout } from "@/lib/daily/readout-types";
import type { Db } from "@/lib/db/client";
import { auditReports, connections, dailyReadouts, findings, pageSnapshots, pageState, runs, shopifyInstallations, siteSettings, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeStorefront, type FakeStorefront } from "../../helpers/fake-storefront";

const SHOP = "hui-dev-test.myshopify.com";

describe("isStorefrontGate", () => {
  it("detects the password gate", () => {
    expect(isStorefrontGate("https://teddy-shop.com/password")).toBe(true);
    expect(isStorefrontGate("https://teddy-shop.com/password/")).toBe(true);
    expect(isStorefrontGate("https://teddy-shop.com/password?return_to=%2F")).toBe(true);
    expect(isStorefrontGate("https://teddy-shop.com/")).toBe(false);
    expect(isStorefrontGate("https://teddy-shop.com/products/password")).toBe(false);
    expect(isStorefrontGate("https://teddy-shop.com/passwords")).toBe(false);
    expect(isStorefrontGate("not a url")).toBe(false);
  });
});

describe("unlockStorefront", () => {
  let sf: FakeStorefront;
  beforeEach(() => {
    sf = fakeStorefront();
  });

  it("unlocks with the right password and returns the cookie", async () => {
    const result = await unlockStorefront(sf.origin, sf.store.password, sf.fetch);
    expect(result).toEqual({ ok: true, cookie: sf.cookie });
    const post = sf.calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe(`${sf.origin}/password`);
    expect(post.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(post.body))).toEqual({ form_type: "storefront_password", utf8: "✓", password: sf.store.password });
    // Every request: the store's own host, redirects not followed, the password never in a URL.
    for (const c of sf.calls) {
      expect(c.host).toBe(sf.host);
      expect(c.redirect).toBe("manual");
      expect(c.url).not.toContain("sesame");
    }
  });

  it("a wrong password is wrong_password, whether Shopify redirects back to the form or shows it again", async () => {
    expect(await unlockStorefront(sf.origin, "nope", sf.fetch)).toEqual({ ok: false, reason: "wrong_password" });
    sf.store.wrongAnswer = "page";
    expect(await unlockStorefront(sf.origin, "nope", sf.fetch)).toEqual({ ok: false, reason: "wrong_password" });
  });

  it("a wrong password answered with the password page again is wrong_password, even with an hCaptcha newsletter form on it", async () => {
    sf.store.wrongAnswer = "page_with_newsletter";
    expect(await unlockStorefront(sf.origin, "nope", sf.fetch)).toEqual({ ok: false, reason: "wrong_password" });
    // A 200 challenge page without the password form is still an error.
    const fetch: typeof sf.fetch = async (url, init) =>
      init?.method === "POST"
        ? new Response(`<html><body><div class="h-captcha" data-sitekey="x"></div></body></html>`, { status: 200, headers: { "content-type": "text/html" } })
        : sf.fetch(url, init);
    expect(await unlockStorefront(sf.origin, "nope", fetch)).toEqual({ ok: false, reason: "error" });
  });

  it("a password form that itself carries a challenge is error, whatever the password: HUI can't tell a wrong one", async () => {
    const challenged = `<html><body><form method="post" action="/password"><input type="hidden" name="form_type" value="storefront_password"><input type="password" name="password"><div class="h-captcha" data-sitekey="x"></div></form></body></html>`;
    const fetch: typeof sf.fetch = async (url, init) =>
      init?.method === "POST" ? new Response(challenged, { status: 200, headers: { "content-type": "text/html" } }) : sf.fetch(url, init);
    expect(await unlockStorefront(sf.origin, sf.store.password, fetch)).toEqual({ ok: false, reason: "error" });
    expect(await unlockStorefront(sf.origin, "nope", fetch)).toEqual({ ok: false, reason: "error" });
    // The same challenge outside the password form (a newsletter signup) leaves it wrong_password.
    sf.store.wrongAnswer = "page_with_newsletter";
    expect(await unlockStorefront(sf.origin, "nope", sf.fetch)).toEqual({ ok: false, reason: "wrong_password" });
  });

  it("a cookie the unlock reply deletes is not sent back", async () => {
    const fetch: typeof sf.fetch = async (url, init) => {
      const res = await sf.fetch(url, init);
      if (init?.method === "POST") {
        return new Response(null, {
          status: 302,
          headers: [
            ["location", res.headers.get("location")!],
            ...res.headers.getSetCookie().map((c): [string, string] => ["set-cookie", c]),
            ["set-cookie", "_shopify_s=; Max-Age=0; path=/"],
            ["set-cookie", "_old=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/"],
          ],
        });
      }
      if ((init?.method ?? "GET") === "GET" && new URL(url).pathname === "/") {
        return new Response(null, {
          status: 302,
          headers: [["location", `${sf.origin}/password`], ["set-cookie", "_shopify_s=abc; path=/"], ["set-cookie", "_old=1; path=/"], ["set-cookie", "keep=1; path=/"]],
        });
      }
      return res;
    };
    expect(await unlockStorefront(sf.origin, sf.store.password, fetch)).toEqual({ ok: true, cookie: `keep=1; ${sf.cookie}` });
  });

  it("the dev store's token form: posts its authenticity_token with the password page's cookies, and unlocks", async () => {
    sf.store.theme = "token";
    const result = await unlockStorefront(sf.origin, sf.store.password, sf.fetch);
    expect(result.ok).toBe(true);
    const post = sf.calls.find((c) => c.method === "POST")!;
    // Every hidden input of the form as-is, plus the password; no legacy fields the theme doesn't have.
    expect(Object.fromEntries(new URLSearchParams(post.body))).toEqual({ authenticity_token: "t0k3n-1-per-session", password: sf.store.password });
    expect(post.headers.Cookie).toContain("_shopify_essential=sess1");
    expect(post.headers.Cookie).toContain("localization=1");
    // The right password sets no new cookie: the session HUI already has goes back to the crawl.
    // The token and the password are in nothing returned.
    const cookie = (result as { cookie: string }).cookie;
    expect(cookie).toContain("_shopify_essential=sess1");
    expect(cookie).not.toContain("t0k3n");
    expect(cookie).not.toContain("sesame");
    expect(sf.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /", "GET /password", "POST /password", "GET /"]);
    // With no cookie to show for it, HUI checks that the session really opens the store.
    expect(sf.calls.at(-1)!.headers.Cookie).toBe(cookie);
  });

  it("a right answer with no new cookie whose session still meets the gate, or can't be checked, is error", async () => {
    sf.store.theme = "token";
    const after = (home: () => Response): typeof sf.fetch => {
      let posted = false;
      return async (url, init) => {
        if (posted) return home();
        if (init?.method === "POST") posted = true;
        return sf.fetch(url, init);
      };
    };
    const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    const unlock = (home: () => Response) => unlockStorefront(sf.origin, sf.store.password, after(home));
    expect(await unlock(redirect(`${sf.origin}/password`))).toEqual({ ok: false, reason: "error" });
    expect(await unlock(redirect(`${sf.origin}/challenge`))).toEqual({ ok: false, reason: "error" });
    expect(await unlock(redirect("https://elsewhere.example/"))).toEqual({ ok: false, reason: "error" });
    expect(await unlock(() => new Response("busy", { status: 503 }))).toEqual({ ok: false, reason: "error" });
    // A store that sends visitors to their language's home page is open.
    expect((await unlock(redirect(`${sf.origin}/en`))).ok).toBe(true);
  });

  it("the dev store's token form: a wrong password re-renders the form with 200 and is wrong_password", async () => {
    sf.store.theme = "token";
    expect(await unlockStorefront(sf.origin, "nope", sf.fetch)).toEqual({ ok: false, reason: "wrong_password" });
  });

  it("a password page whose form carries a challenge is error, and no password is sent", async () => {
    const challenged = `<html><body><form action="/password" method="post"><input type="hidden" name="authenticity_token" value="x"><input type="password" name="password"><div class="h-captcha"></div></form></body></html>`;
    const fetch: typeof sf.fetch = async (url, init) =>
      (init?.method ?? "GET") === "GET" && new URL(url).pathname === "/password"
        ? new Response(challenged, { status: 200, headers: { "content-type": "text/html" } })
        : sf.fetch(url, init);
    expect(await unlockStorefront(sf.origin, sf.store.password, fetch)).toEqual({ ok: false, reason: "error" });
    expect(sf.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("a password page with no password form falls back to the standard fields", async () => {
    const fetch: typeof sf.fetch = async (url, init) =>
      (init?.method ?? "GET") === "GET" && new URL(url).pathname === "/password"
        ? new Response("<html><body>Opening soon</body></html>", { status: 200, headers: { "content-type": "text/html" } })
        : sf.fetch(url, init);
    expect(await unlockStorefront(sf.origin, sf.store.password, fetch)).toEqual({ ok: true, cookie: sf.cookie });
    const post = sf.calls.find((c) => c.method === "POST")!;
    expect(Object.fromEntries(new URLSearchParams(post.body))).toEqual({ form_type: "storefront_password", utf8: "✓", password: sf.store.password });
  });

  it("a storefront that isn't locked is not_protected, and no password is sent", async () => {
    sf.store.locked = false;
    expect(await unlockStorefront(sf.origin, sf.store.password, sf.fetch)).toEqual({ ok: false, reason: "not_protected" });
    expect(sf.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("a network failure, a server error or a challenge is error, and the password is in nothing returned", async () => {
    sf.store.down = true;
    expect(await unlockStorefront(sf.origin, sf.store.password, sf.fetch)).toEqual({ ok: false, reason: "error" });
    sf.store.down = false;
    sf.store.serverError = true;
    expect(await unlockStorefront(sf.origin, sf.store.password, sf.fetch)).toEqual({ ok: false, reason: "error" });
    sf.store.serverError = false;
    // A challenge (CAPTCHA) is never solved or worked around.
    sf.store.challenge = true;
    const challenged = await unlockStorefront(sf.origin, sf.store.password, sf.fetch);
    expect(challenged).toEqual({ ok: false, reason: "error" });
    expect(sf.calls.filter((c) => c.path === "/challenge")).toHaveLength(0);
  });

  it("a redirect that leaves /password without a session cookie is error", async () => {
    const fetch: typeof sf.fetch = async (url, init) =>
      init?.method === "POST" ? new Response(null, { status: 302, headers: { location: "/" } }) : sf.fetch(url, init);
    expect(await unlockStorefront(sf.origin, sf.store.password, fetch)).toEqual({ ok: false, reason: "error" });
  });
});

describe("a Shopify site's crawl", () => {
  let db: Db;
  let siteId: string;
  let sf: FakeStorefront;

  const crawl = vi.fn((url: string, opts: CrawlOptions) => crawlSite(url, { ...opts, fetchImpl: sf.fetch, delayMs: 0 }));

  async function linkShopify(primaryHost: string | null = "teddy-shop.com") {
    await db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "active", shopPrimaryHost: primaryHost, installedAt: new Date() });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", secretEnc: "", capabilities: [], shopDomain: SHOP });
  }
  async function savePassword(password: string) {
    await db.insert(siteSettings).values({ siteId, storefrontPasswordEnc: encryptSecret(password, SECRET_CONTEXT.storefrontPassword(siteId)) });
  }
  async function dailyRun(localDate = "2026-12-14") {
    const [run] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate }).returning();
    const deps: DailyDeps = {
      db,
      crawl,
      fetchCwv: vi.fn(async () => []),
      gsc: { refresh: vi.fn(), fetch: vi.fn() },
      pagespeedKey: null,
      now: () => new Date("2026-12-14T06:00:00Z"),
      storefrontFetch: sf.fetch,
    };
    await executeDailyRun(run!.id, deps);
    const [row] = await db.select().from(dailyReadouts).where(eq(dailyReadouts.runId, run!.id));
    return { runId: run!.id, readout: row!.data as DailyReadout };
  }
  async function auditRun() {
    const [run] = await db.insert(runs).values({ siteId, type: "audit", mode: "paid", tokenBudget: 100_000 }).returning();
    const deps: AuditDeps = {
      db,
      crawl,
      fetchCwv: vi.fn(async () => []),
      model: "m" as never,
      recorder: dbStepRecorder(db),
      pagespeedKey: null,
      now: () => new Date("2026-12-14T06:00:00Z"),
      generate: vi.fn(async () => {
        throw new Error("no AI in this test");
      }) as never,
      storefrontFetch: sf.fetch,
    };
    await executeAudit(run!.id, deps);
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, run!.id));
    return { runId: run!.id, report: report! };
  }
  const posts = () => sf.calls.filter((c) => c.method === "POST");

  beforeEach(async () => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    db = await createTestDb();
    sf = fakeStorefront();
    crawl.mockClear();
    const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://teddy-shop.com/", domain: "teddy-shop.com", dailyEnabled: true }).returning();
    siteId = site!.id;
  });

  it("a crawl of a locked store without a password records the locked notice and no findings", async () => {
    await linkShopify();
    const { readout } = await dailyRun();
    expect(readout.reachability).toBe("blocked");
    expect(readout.notMeasured).toContainEqual({ what: "Site checks", reason: STOREFRONT_LOCKED_MESSAGE });
    expect(readout.checks.keys).toBeNull();
    expect(await db.select().from(pageState)).toHaveLength(0);

    const { report } = await auditRun();
    expect(report.notMeasured).toContainEqual({ category: "technical", reason: STOREFRONT_LOCKED_MESSAGE });
    expect(await db.select().from(findings)).toHaveLength(0);
    expect(await db.select().from(pageSnapshots)).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it("a crawl with the stored password reads the pages", async () => {
    await linkShopify();
    await savePassword(sf.store.password);
    const { readout } = await dailyRun();
    expect(readout.reachability).toBe("ok");
    const urls = (await db.select().from(pageState)).map((p) => p.url).sort();
    expect(urls).toEqual([`${sf.origin}/`, `${sf.origin}/collections/toys`, `${sf.origin}/products/bear`]);
    // Unlocked once for the whole run, not per page; the cookie went with the page requests.
    expect(posts()).toHaveLength(1);
    const page = sf.calls.find((c) => c.method === "GET" && c.path === "/products/bear")!;
    expect(page.headers.Cookie).toBe(sf.cookie);

    sf.calls.length = 0;
    const { report } = await auditRun();
    expect(JSON.stringify(report.notMeasured)).not.toContain(STOREFRONT_LOCKED_MESSAGE);
    expect((await db.select().from(pageSnapshots)).map((p) => p.url).sort()).toEqual(urls);
    expect(posts()).toHaveLength(1);
  });

  it("a stored password that stopped working records the locked notice and keeps the last good pages", async () => {
    await linkShopify();
    await savePassword(sf.store.password);
    await dailyRun("2026-12-14");
    expect(await db.select().from(pageState)).toHaveLength(3);
    sf.store.password = "changed by the merchant";
    sf.calls.length = 0;
    const { readout } = await dailyRun("2026-12-15");
    expect(readout.notMeasured).toContainEqual({ what: "Site checks", reason: STOREFRONT_LOCKED_MESSAGE });
    expect(await db.select().from(pageState)).toHaveLength(3);
    // Nothing but the unlock attempt (GET /, GET /password, POST /password) reached the store.
    expect(sf.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /", "GET /password", "POST /password"]);
    expect(JSON.stringify(readout)).not.toContain("open sesame");
  });

  it("a storefront that can't be reached while unlocking is a failed crawl, as today", async () => {
    await linkShopify();
    await savePassword(sf.store.password);
    sf.store.serverError = true;
    const { readout } = await dailyRun();
    expect(readout.reachability).toBe("unreachable");
    expect(readout.notMeasured).toContainEqual({ what: "Site checks", reason: SITE_UNREACHABLE_REASON });
    const { report } = await auditRun();
    expect(report.notMeasured).toContainEqual({ category: "technical", reason: NO_PAGES_REASON });
  });

  it("the store's primary host is unlocked and crawled, never the site's other address", async () => {
    await db.update(sites).set({ url: "https://www.teddy-shop.com/" }).where(eq(sites.id, siteId));
    await linkShopify("teddy-shop.com");
    await savePassword(sf.store.password);
    await dailyRun();
    expect(new Set(sf.calls.map((c) => c.host))).toEqual(new Set(["teddy-shop.com"]));
    expect(crawl.mock.calls[0]![0]).toBe("https://teddy-shop.com/");
  });

  it("the dev store's token theme is unlocked and crawled", async () => {
    sf.store.theme = "token";
    await linkShopify();
    await savePassword(sf.store.password);
    const { readout } = await dailyRun();
    expect(readout.notMeasured ?? []).not.toContainEqual(expect.objectContaining({ reason: STOREFRONT_LOCKED_MESSAGE }));
    expect(sf.calls.some((c) => c.method === "GET" && c.path === "/products/bear" && (c.headers.Cookie ?? "").includes("_shopify_essential=sess"))).toBe(true);
  });

  it("the dev store's token theme with a wrong stored password records the locked notice", async () => {
    sf.store.theme = "token";
    await linkShopify();
    await savePassword("wrong");
    const { readout } = await dailyRun();
    expect(JSON.stringify(readout)).toContain(STOREFRONT_LOCKED_MESSAGE);
  });

  it("a store whose connection is in error (token rejected) is still unlocked: the storefront needs no token", async () => {
    await linkShopify();
    await db.update(connections).set({ status: "error" }).where(eq(connections.siteId, siteId));
    await savePassword(sf.store.password);
    await dailyRun();
    expect(posts()).toHaveLength(1);
    expect(crawl.mock.calls[0]![1].sameOriginHeaders).toEqual({ Cookie: sf.cookie });
  });

  it("an internationalised primary host is unlocked and crawled by its ASCII (xn--) name", async () => {
    sf = fakeStorefront({ host: "xn--tddy-shop-v4a.com" });
    await linkShopify("Tëddy-Shop.com");
    await savePassword(sf.store.password);
    await dailyRun();
    expect(new Set(sf.calls.map((c) => c.host))).toEqual(new Set(["xn--tddy-shop-v4a.com"]));
    expect(posts()).toHaveLength(1);
  });

  it("a site without a Shopify connection is crawled as before, even with a stored password", async () => {
    await savePassword(sf.store.password);
    sf.store.locked = false;
    await dailyRun();
    expect(crawl).toHaveBeenCalledTimes(1);
    expect(crawl.mock.calls[0]![0]).toBe("https://teddy-shop.com/");
    expect(crawl.mock.calls[0]![1].sameOriginHeaders).toBeUndefined();
    expect(posts()).toHaveLength(0);
  });

  it("a wrong stored password ends the run succeeded, with nothing of the password in it", async () => {
    await linkShopify();
    await savePassword("wrong");
    const { runId } = await dailyRun();
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(run!.error ?? "").not.toContain("wrong");
  });
});
