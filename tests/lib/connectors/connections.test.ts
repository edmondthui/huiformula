import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectWordPress,
  disconnectWordPress,
  getConnectionSummary,
  markConnectionError,
  secretsFor,
  PLUGIN_UPDATE_MESSAGE,
  refreshConnection,
  settleWpUrl,
  SHOPIFY_FIRST_MESSAGE,
  type ShopifySummary,
} from "@/lib/connectors/connections";
import { connectorForSite } from "@/lib/connectors/registry";
import { createSafeFetch } from "@/lib/crawl/safe-fetch";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { AUTH_MESSAGE, FIREWALL_MESSAGE } from "@/lib/connectors/wp-client";
import { createTestDb } from "../../helpers/db";
import { fakeShopify, type FakeShopify } from "../../helpers/fake-shopify";
import { fakeWordPress } from "../../helpers/fake-wp";

let db: Db;
let siteId: string;

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acc1", url: "https://shop.example/", domain: "shop.example" })
    .returning();
  siteId = site.id;
});

const input = (wp: ReturnType<typeof fakeWordPress>, over: Record<string, string> = {}) => ({
  wpUrl: wp.origin,
  wpUser: wp.user,
  appPassword: wp.password,
  ...over,
});
const row = async () => (await db.select().from(connections))[0];

describe("secrets of a Shopify site", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const ACCESS = "shpat_access_0123456789abcdef";
  const REFRESH = "shprt_refresh_0123456789abcdef";

  beforeEach(async () => {
    await db.insert(shopifyInstallations).values({
      shopDomain: SHOP,
      appId: "app",
      status: "active",
      installedAt: new Date(),
      accessEnc: encryptSecret(ACCESS, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
      refreshEnc: encryptSecret(REFRESH, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
    });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
  });

  it("secretsFor returns the access and refresh tokens", async () => {
    expect((await secretsFor(db, siteId)).sort()).toEqual([ACCESS, REFRESH].sort());
  });

  it("markConnectionError scrubs both tokens from the stored message", async () => {
    await markConnectionError(db, siteId, `rejected ${ACCESS} and ${REFRESH}`);
    const stored = await row();
    expect(stored.status).toBe("error");
    expect(stored.lastError).not.toContain(ACCESS);
    expect(stored.lastError).not.toContain(REFRESH);
    expect(stored.lastError).toContain("rejected");
  });

  it("an installation with no tokens gives nothing to scrub, and a missing one does not throw", async () => {
    await db.update(shopifyInstallations).set({ accessEnc: "", refreshEnc: null });
    expect(await secretsFor(db, siteId)).toEqual([]);
    await db.delete(shopifyInstallations);
    expect(await secretsFor(db, siteId)).toEqual([]);
  });
});

describe("connectWordPress", () => {
  it("checks the user, the plugin and one post, then stores the connection encrypted", async () => {
    const wp = fakeWordPress();
    wp.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
    const res = await connectWordPress(db, siteId, input(wp), wp.fetch);
    expect(res).toEqual({ ok: true, pluginInstalled: true, message: null });
    expect(wp.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://shop.example/wp-json/",
      "GET https://shop.example/wp-json/wp/v2/users/me?context=edit",
      "GET https://shop.example/wp-json/hui/v1/status",
      expect.stringContaining("GET https://shop.example/wp-json/wp/v2/posts?context=edit&per_page=1"),
    ]);
    const stored = await row();
    expect(stored).toMatchObject({
      siteId,
      platform: "wordpress",
      status: "active",
      wpUrl: "https://shop.example",
      wpUser: "hui",
      pluginVersion: "1.1.0",
      seoPlugin: "yoast",
      lastError: null,
    });
    expect(stored.secretEnc).not.toContain(wp.password);
    expect(decryptSecret(stored.secretEnc, SECRET_CONTEXT.wpPassword(siteId))).toBe(wp.password);
    expect(stored.lastCheckedAt).toBeInstanceOf(Date);
    expect(stored.capabilities).toEqual(expect.arrayContaining(["seo_title", "noindex", "slug_change", "image_alt", "post_terms"]));
    // An Administrator with plugin 1.1.0 and Yoast gets every site-level type too.
    for (const type of ["robots_txt", "llms_txt", "site_tagline", "seo_template", "redirect"]) {
      expect(stored.capabilities).toContain(type);
    }
  });

  it("a Shopify link made in another tab while WordPress was being checked is kept", async () => {
    const wp = fakeWordPress();
    const racing: typeof wp.fetch = async (url, init) => {
      if (String(url).includes("/wp/v2/posts")) {
        await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
      }
      return wp.fetch(url, init);
    };
    expect(await connectWordPress(db, siteId, input(wp), racing)).toEqual({ ok: false, error: SHOPIFY_FIRST_MESSAGE });
    expect(await row()).toMatchObject({ platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "" });
  });

  it("normalizes the address to https://host and accepts the www twin", async () => {
    const wp = fakeWordPress();
    for (const wpUrl of ["shop.example", "http://shop.example/wp-admin/", "https://shop.example/wp-login.php", "  HTTPS://Shop.Example/?x=1 "]) {
      expect((await connectWordPress(db, siteId, input(wp, { wpUrl }), wp.fetch)).ok).toBe(true);
      expect((await row()).wpUrl).toBe("https://shop.example");
    }
    const www = fakeWordPress({ origin: "https://www.shop.example" });
    expect((await connectWordPress(db, siteId, input(www), www.fetch)).ok).toBe(true);
    expect((await row()).wpUrl).toBe("https://www.shop.example");
    expect(await db.select().from(connections)).toHaveLength(1);
  });

  it("switches to the www twin when the typed address redirects there, before sending the password", async () => {
    const www = fakeWordPress({ origin: "https://www.shop.example" });
    www.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
    const apexCalls: { url: string; auth: boolean }[] = [];
    const fetch: typeof www.fetch = async (url, init) => {
      const u = new URL(String(url));
      if (u.hostname === "shop.example") {
        const auth = new Headers(init?.headers).has("authorization");
        apexCalls.push({ url: u.toString(), auth });
        return new Response(null, { status: 301, headers: { location: `https://www.shop.example${u.pathname}` } });
      }
      return www.fetch(url, init);
    };
    const res = await connectWordPress(db, siteId, input(www, { wpUrl: "https://shop.example" }), fetch);
    expect(res.ok).toBe(true);
    expect((await row()).wpUrl).toBe("https://www.shop.example");
    expect(apexCalls).toEqual([{ url: "https://shop.example/wp-json/", auth: false }]);
  });

  it("refuses another host with the exact copy and sends nothing", async () => {
    const wp = fakeWordPress();
    const sent = vi.fn();
    for (const wpUrl of [
      "https://evil.example",
      "https://blog.shop.example",
      "https://shop.example.evil.example",
      "https://shop.example@evil.example",
      "https://shop.example:8443",
      "https://10.0.0.5",
      "http://localhost",
      "ftp://shop.example",
      "",
    ]) {
      expect(await connectWordPress(db, siteId, input(wp, { wpUrl }), sent)).toEqual({
        ok: false,
        error: "That address isn't this site. Use the WordPress address for shop.example.",
      });
    }
    expect(sent).not.toHaveBeenCalled();
    expect(await row()).toBeUndefined();
  });

  it("refuses a WordPress in a subfolder with the exact copy and sends nothing", async () => {
    const wp = fakeWordPress();
    const sent = vi.fn();
    for (const wpUrl of ["https://shop.example/blog", "shop.example/blog/", "https://shop.example/blog/wp-admin/", "https://www.shop.example/wp/wp-login.php"]) {
      expect(await connectWordPress(db, siteId, input(wp, { wpUrl }), sent)).toEqual({
        ok: false,
        error: "HUI can't connect to WordPress installed in a subfolder yet. Use a site where WordPress runs at the main address.",
      });
    }
    // Another host is still "not this site", whatever its path.
    expect(await connectWordPress(db, siteId, input(wp, { wpUrl: "https://evil.example/blog" }), sent)).toEqual({
      ok: false,
      error: "That address isn't this site. Use the WordPress address for shop.example.",
    });
    expect(sent).not.toHaveBeenCalled();
    expect(await row()).toBeUndefined();
  });

  it("refuses a host that resolves to a private address, with no request to it", async () => {
    const wp = fakeWordPress();
    const sent = vi.fn();
    const fetch = createSafeFetch({ resolve: async () => ["192.168.1.10"], fetchImpl: sent });
    const res = await connectWordPress(db, siteId, input(wp), fetch);
    expect(res).toEqual({ ok: false, error: "HUI can't connect to that address." });
    expect(sent).not.toHaveBeenCalled();
    expect(await row()).toBeUndefined();
  });

  it("reports a rejected login with the exact copy, without the password", async () => {
    const wp = fakeWordPress();
    const res = await connectWordPress(db, siteId, input(wp, { appPassword: "wrong WRONG 9999 pass" }), wp.fetch);
    expect(res).toEqual({ ok: false, error: "WordPress didn't accept that username and application password." });
    expect(await row()).toBeUndefined();
  });

  it("requires edit_posts, edit_pages and edit_others_posts", async () => {
    for (const cap of ["edit_posts", "edit_pages", "edit_others_posts"]) {
      const wp = fakeWordPress({ caps: { [cap]: false } });
      expect(await connectWordPress(db, siteId, input(wp), wp.fetch)).toEqual({
        ok: false,
        error: "That WordPress user can't edit posts and pages. Use an Administrator or Editor account.",
      });
    }
    expect(await row()).toBeUndefined();
  });

  it("connects without the plugin, with content-only capabilities and the install note", async () => {
    const wp = fakeWordPress({ plugin: null });
    expect(await connectWordPress(db, siteId, input(wp), wp.fetch)).toEqual({
      ok: true,
      pluginInstalled: false,
      message:
        "Connected. Install the HUI Connector plugin to let HUI change SEO titles, descriptions, canonicals, schema and redirects.",
    });
    const stored = await row();
    expect(stored.pluginVersion).toBeNull();
    expect(stored.seoPlugin).toBeNull();
    expect([...stored.capabilities].sort()).toEqual(
      // The tagline is core settings: an Administrator can change it without the plugin.
      ["broken_link_fix", "content_edit", "excerpt", "faq_section", "image_alt", "internal_link", "post_terms", "site_tagline", "summary_block"],
    );
  });

  it("leaves noindex out on AIOSEO sites", async () => {
    const wp = fakeWordPress({ plugin: { version: "1.1.0", seo: "aioseo" } });
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const stored = await row();
    expect(stored.seoPlugin).toBe("aioseo");
    expect(stored.capabilities).not.toContain("noindex");
    expect(stored.capabilities).toContain("canonical");
  });

  it("does not connect when WordPress is down, redirects, or hides post content", async () => {
    const down = fakeWordPress();
    down.setIntercept(() => new Response("x", { status: 502 }));
    expect(await connectWordPress(db, siteId, input(down), down.fetch)).toMatchObject({ ok: false });

    const moved = fakeWordPress();
    moved.setIntercept(() => new Response(null, { status: 301, headers: { location: "https://www.shop.example/" } }));
    expect(await connectWordPress(db, siteId, input(moved), moved.fetch)).toEqual({
      ok: false,
      error: "WordPress redirected; check the site address.",
    });
    // The password-free address check, then the first signed request: nothing follows the redirect.
    expect(moved.calls.map((c) => c.url)).toEqual([
      "https://shop.example/wp-json/",
      "https://shop.example/wp-json/wp/v2/users/me?context=edit",
    ]);

    const hidden = fakeWordPress();
    hidden.setIntercept((call) =>
      call.path === "/wp-json/wp/v2/posts" ? hidden.json(200, [{ id: 1, content: { rendered: "<p>x</p>" } }]) : undefined,
    );
    expect(await connectWordPress(db, siteId, input(hidden), hidden.fetch)).toMatchObject({ ok: false });
    expect(await row()).toBeUndefined();
  });

  it("a firewall's 403 at connect says a firewall may be blocking HUI, not that the password is wrong (M3)", async () => {
    const wp = fakeWordPress();
    wp.setIntercept(() => new Response("<html>Sorry, you have been blocked</html>", { status: 403, headers: { "content-type": "text/html" } }));
    const res = await connectWordPress(db, siteId, input(wp), wp.fetch);
    expect(res).toEqual({ ok: false, error: FIREWALL_MESSAGE });
    expect(FIREWALL_MESSAGE).not.toBe(AUTH_MESSAGE);
    expect(await row()).toBeUndefined();
  });

  it("keeps a working connection when a later attempt fails", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    await connectWordPress(db, siteId, input(wp, { appPassword: "wrong WRONG 9999 pass" }), wp.fetch);
    const stored = await row();
    expect(stored.status).toBe("active");
    expect(decryptSecret(stored.secretEnc, SECRET_CONTEXT.wpPassword(siteId))).toBe(wp.password);
  });

  it("never returns or stores the password in any error", async () => {
    const wp = fakeWordPress();
    const token = Buffer.from(`${wp.user}:${wp.password}`).toString("base64");
    for (const status of [400, 401, 403, 404, 500]) {
      wp.setIntercept(() => wp.wpError(status, "hui_echo", `denied for ${wp.password} / Basic ${token}`));
      const res = await connectWordPress(db, siteId, input(wp), wp.fetch);
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain(wp.password);
      expect(JSON.stringify(res)).not.toContain(token);
    }
  });
});

describe("summary, error marking, disconnect", () => {
  it("summarizes the connection without any secret", async () => {
    expect(await getConnectionSummary(db, siteId)).toBeNull();
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const summary = await getConnectionSummary(db, siteId);
    expect(summary).toMatchObject({
      platform: "wordpress",
      status: "active",
      wpUrl: "https://shop.example",
      wpUser: "hui",
      pluginInstalled: true,
      pluginVersion: "1.1.0",
      seoPlugin: "yoast",
      lastError: null,
    });
    const text = JSON.stringify(summary);
    expect(text).not.toContain(wp.password);
    expect(text).not.toContain((await row()).secretEnc);
    expect(Object.keys(summary!).some((k) => /secret|password/i.test(k))).toBe(false);
  });

  it("markConnectionError stores a scrubbed, bounded message and stops using the connection", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const token = Buffer.from(`${wp.user}:${wp.password}`).toString("base64");
    await markConnectionError(db, siteId, `401 for ${wp.password} (Basic ${token}) ${"x".repeat(1000)}`);
    const stored = await row();
    expect(stored.status).toBe("error");
    expect(stored.lastError).not.toContain(wp.password);
    expect(stored.lastError).not.toContain(token);
    expect(stored.lastError).toContain("[redacted]");
    expect(stored.lastError!.length).toBeLessThanOrEqual(300);
    expect((await connectorForSite(db, siteId, wp.fetch)).platform).toBe("manual");
  });

  it("disconnect destroys the stored password and falls back to manual", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    await disconnectWordPress(db, siteId);
    const stored = await row();
    expect(stored.status).toBe("disconnected");
    expect(stored.secretEnc).toBe("");
    expect(stored.capabilities).toEqual([]);
    expect((await connectorForSite(db, siteId, wp.fetch)).platform).toBe("manual");
    // A late error report must not resurrect it as "error".
    await markConnectionError(db, siteId, "boom");
    expect((await row()).status).toBe("disconnected");
  });
});

describe("connectorForSite", () => {
  it("is manual without a connection, reading the live page", async () => {
    const page = vi.fn(async () => new Response("<html><head><title>Live</title></head></html>", { status: 200 }));
    const c = await connectorForSite(db, siteId, page);
    await c.read("seo_title", { url: "https://shop.example/a/", objectType: null, objectId: null });
    expect((page.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1].headers["User-Agent"]).toBe("HUI-Connector/1.1 (+https://huiformula.com)");
    expect(c.platform).toBe("manual");
    expect(c.write).toBeUndefined();
    expect(await c.read("seo_title", { url: "https://shop.example/a/", objectType: null, objectId: null })).toEqual({
      ok: true,
      value: "Live",
    });
  });

  it("is the WordPress connector for an active connection, using the stored password", async () => {
    const wp = fakeWordPress();
    wp.addPost({ id: 11, slug: "a" });
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const c = await connectorForSite(db, siteId, wp.fetch);
    expect(c.platform).toBe("wordpress");
    const t = await c.resolve("https://shop.example/a/");
    expect(t).toMatchObject({ objectType: "post", objectId: 11 });
    await c.write!("seo_title", t, "Hello");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Hello");
    expect(c.supports("robots_txt")).toBe(true);
  });

  it("falls back to manual and flags the connection when the password can't be decrypted", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    expect((await connectorForSite(db, siteId, wp.fetch)).platform).toBe("manual");
    expect((await row()).status).toBe("error");
  });
});

describe("site-level capabilities and refreshConnection", () => {
  const SITE_WIDE = ["robots_txt", "llms_txt", "site_tagline", "seo_template"];

  it("plugin 1.0.0: no plugin site-level types, with the update note", async () => {
    const wp = fakeWordPress({ plugin: { version: "1.0.0", seo: "yoast" } });
    expect(PLUGIN_UPDATE_MESSAGE).toBe(
      "Update the HUI Connector plugin to let HUI change robots.txt, llms.txt, redirects and title templates.",
    );
    expect(await connectWordPress(db, siteId, input(wp), wp.fetch)).toEqual({
      ok: true,
      pluginInstalled: true,
      message: PLUGIN_UPDATE_MESSAGE,
    });
    const stored = await row();
    for (const type of ["robots_txt", "llms_txt", "seo_template", "redirect", "slug_change"]) {
      expect(stored.capabilities).not.toContain(type);
    }
    expect((await getConnectionSummary(db, siteId))!.note).toBe(PLUGIN_UPDATE_MESSAGE);
  });

  it("an Editor gets redirects but no site-wide type, and the connector knows it can't manage options", async () => {
    const wp = fakeWordPress({ caps: { manage_options: false } });
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const stored = await row();
    expect(stored.capabilities).toContain("redirect");
    for (const type of SITE_WIDE) expect(stored.capabilities).not.toContain(type);
    const c = await connectorForSite(db, siteId, wp.fetch);
    for (const type of SITE_WIDE) expect(c.supports(type as never)).toBe(false);
    expect((await getConnectionSummary(db, siteId))!.note).toBeNull();
  });

  it("leaves robots.txt out when the site has a real robots.txt", async () => {
    const wp = fakeWordPress();
    wp.state.robots.physical = true;
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const stored = await row();
    expect(stored.capabilities).not.toContain("robots_txt");
    expect(stored.capabilities).toContain("llms_txt");
  });

  it("refresh recomputes capabilities from the current status", async () => {
    const wp = fakeWordPress({ plugin: { version: "1.0.0", seo: "yoast" } });
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const firstChecked = (await row()).lastCheckedAt!;
    expect((await row()).capabilities).not.toContain("robots_txt");

    wp.state.plugin = { version: "1.1.0", seo: "rankmath" };
    wp.state.llms.physical = true;
    wp.calls.length = 0;
    const summary = await refreshConnection(db, siteId, wp.fetch);
    expect(wp.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /wp-json/wp/v2/users/me",
      "GET /wp-json/hui/v1/status",
    ]);
    expect(summary).toMatchObject({ status: "active", pluginVersion: "1.1.0", seoPlugin: "rankmath", note: null });
    const stored = await row();
    expect(stored.capabilities).toEqual(expect.arrayContaining(["robots_txt", "seo_template", "redirect", "slug_change"]));
    expect(stored.capabilities).not.toContain("llms_txt");
    expect(stored.lastCheckedAt!.getTime()).toBeGreaterThanOrEqual(firstChecked.getTime());

    // The user was demoted to Editor.
    wp.state.caps.manage_options = false;
    await refreshConnection(db, siteId, wp.fetch);
    for (const type of SITE_WIDE) expect((await row()).capabilities).not.toContain(type);
  });

  it("refresh marks the connection broken on a rejected login or lost capabilities", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    wp.state.caps.edit_others_posts = false;
    expect(await refreshConnection(db, siteId, wp.fetch)).toMatchObject({
      status: "error",
      lastError: "That WordPress user can't edit posts and pages. Use an Administrator or Editor account.",
    });

    const other = fakeWordPress({ password: "zzzz zzzz zzzz zzzz zzzz zzzz" });
    await db.update(connections).set({ status: "active", lastError: null });
    expect(await refreshConnection(db, siteId, other.fetch)).toMatchObject({
      status: "error",
      lastError: "WordPress didn't accept that username and application password.",
    });
  });

  it("refresh keeps a working connection when a firewall answers 403 (M3)", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const before = await row();
    wp.setIntercept(() => new Response("<html>Blocked</html>", { status: 403 }));
    expect(await refreshConnection(db, siteId, wp.fetch)).toMatchObject({ status: "active", lastError: null });
    expect((await row()).capabilities).toEqual(before.capabilities);
    // A WordPress login refusal still marks it.
    wp.setIntercept(() => wp.wpError(403, "rest_cannot_access", "Only authenticated users can access the REST API."));
    expect(await refreshConnection(db, siteId, wp.fetch)).toMatchObject({ status: "error", lastError: AUTH_MESSAGE });
  });

  it("refresh keeps the stored connection as it is when WordPress is unreachable", async () => {
    const wp = fakeWordPress();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    const before = await row();
    wp.setIntercept(() => new Response("x", { status: 503 }));
    expect(await refreshConnection(db, siteId, wp.fetch)).toMatchObject({ status: "active", lastError: null });
    expect(await row()).toEqual(before);
  });

  it("refresh does nothing without an active connection", async () => {
    const wp = fakeWordPress();
    expect(await refreshConnection(db, siteId, wp.fetch)).toBeNull();
    await connectWordPress(db, siteId, input(wp), wp.fetch);
    await disconnectWordPress(db, siteId);
    wp.calls.length = 0;
    expect(await refreshConnection(db, siteId, wp.fetch)).toMatchObject({ status: "disconnected" });
    expect(wp.calls).toHaveLength(0);
  });
});

describe("settleWpUrl", () => {
  const answer = (status: number, location?: string) => async () =>
    new Response(null, { status, headers: location ? { location } : {} });

  it("switches between example.com and www.example.com only when WordPress redirects there", async () => {
    expect(await settleWpUrl("https://shop.example", answer(301, "https://www.shop.example/wp-json/"))).toBe("https://www.shop.example");
    expect(await settleWpUrl("https://www.shop.example", answer(308, "https://shop.example/wp-json"))).toBe("https://shop.example");
  });

  it("keeps the address for no redirect, another host, http, a moved path, a port or an error", async () => {
    const keep = "https://shop.example";
    expect(await settleWpUrl(keep, answer(200))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301, "https://evil.example/wp-json/"))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301, "https://www.shop.example.evil/wp-json/"))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301, "http://www.shop.example/wp-json/"))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301, "https://www.shop.example/"))).toBe(keep);
    expect(await settleWpUrl(keep, answer(301, "https://www.shop.example:8443/wp-json/"))).toBe(keep);
    expect(await settleWpUrl(keep, answer(302, "/wp-json/?x=1"))).toBe(keep);
    expect(await settleWpUrl(keep, async () => { throw new Error("offline"); })).toBe(keep);
  });
});

describe("a Shopify connection", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  let shop: FakeShopify;

  beforeEach(async () => {
    shop = fakeShopify();
    vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
    shop.store.shopInfo.primaryHost = "shop.example";
    const now = new Date();
    await db.insert(shopifyInstallations).values({
      shopDomain: SHOP,
      appId: shop.store.clientId,
      scopes: shop.store.scope,
      status: "active",
      installedAt: now,
      shopName: "HUI Dev Test",
      shopPrimaryHost: "shop.example",
      accessEnc: encryptSecret(shop.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
      refreshEnc: encryptSecret(shop.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
      tokenExpiresAt: new Date(now.getTime() + 3600_000),
      refreshExpiresAt: new Date(now.getTime() + 80 * 86_400_000),
    });
    await db.insert(connections).values({
      siteId,
      platform: "shopify",
      status: "active",
      shopDomain: SHOP,
      secretEnc: "",
      capabilities: ["seo_title"],
    });
  });

  it("refreshConnection re-checks it through Shopify and summarizes it", async () => {
    shop.store.shopInfo.name = "Renamed";
    const summary = await refreshConnection(db, siteId, shop.fetch);
    expect(shop.graphqlCalls().map((c) => c.operation)).toEqual(["HuiShopRefresh"]);
    expect(summary).toMatchObject({ platform: "shopify", status: "active", shopDomain: SHOP, shopName: "Renamed" });
    expect(summary!.lastCheckedAt).toBeInstanceOf(Date);
  });

  it("a 401 after a successful token refresh marks the installation and the connection broken", async () => {
    shop.addObject({ type: "product", id: 7, handle: "bear" });
    // Shopify refuses every token, even the one a refresh just issued.
    shop.setIntercept((call) => (call.kind === "graphql" ? new Response("{}", { status: 401 }) : undefined));
    const c = await connectorForSite(db, siteId, shop.fetch);
    expect(c.platform).toBe("shopify");
    await expect(c.resolve("https://shop.example/products/bear")).rejects.toMatchObject({ authFailed: true });
    expect(shop.tokenCalls()).toHaveLength(1);
    const install = (await db.select().from(shopifyInstallations))[0];
    expect(install.status).toBe("error");
    expect(install.lastError).not.toContain(shop.store.accessToken);
    expect((await row()).status).toBe("error");
    expect((await connectorForSite(db, siteId, shop.fetch)).platform).toBe("manual");
  });

  const planOf = async () => (await getConnectionSummary(db, siteId)) as ShopifySummary;

  it("the store that bills the account's plan: billing, with its tier, interval and name", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "pro", billingInterval: "year" });
    expect((await planOf()).plan).toEqual({ state: "billing", tier: "pro", interval: "year", billingShopName: "HUI Dev Test", test: false });
  });

  it("a test charge is marked as one", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingInterval: "month", billingTest: true });
    expect((await planOf()).plan).toMatchObject({ state: "billing", tier: "starter", test: true });
  });

  it("another store's test charge never covers this one; its own beside a card plan is shown as beside it", async () => {
    const OTHER = "hui-dev-b.myshopify.com";
    const [other] = await db.insert(sites).values({ accountId: "acc1", url: "https://devb.example/", domain: "devb.example" }).returning();
    await db.insert(shopifyInstallations).values({
      shopDomain: OTHER, appId: "app", status: "active", installedAt: new Date("2026-01-01T00:00:00Z"), shopName: "Dev B",
      billingStatus: "active", billingPlan: "agency", billingInterval: "month", billingTest: true,
    });
    await db.insert(connections).values({ siteId: other.id, platform: "shopify", status: "active", shopDomain: OTHER, secretEnc: "", capabilities: [] });
    expect((await planOf()).plan).toMatchObject({ state: "none", tier: null });
    await db.insert(subscriptions).values({ id: "sub_t", accountId: "acc1", status: "active", plan: "starter", interval: "month" });
    expect((await planOf()).plan).toMatchObject({ state: "move_from_stripe", tier: "starter" });
    const dev = (await getConnectionSummary(db, other.id)) as ShopifySummary;
    expect(dev.plan).toMatchObject({ state: "billing", tier: "agency", test: true, besidePlan: "other" });
  });

  it("a covered store names the store that bills the plan", async () => {
    const OTHER = "hui-other.myshopify.com";
    const [other] = await db.insert(sites).values({ accountId: "acc1", url: "https://other.example/", domain: "other.example" }).returning();
    await db.insert(shopifyInstallations).values({
      shopDomain: OTHER, appId: "app", status: "active", installedAt: new Date("2026-01-01T00:00:00Z"), shopName: "Other Store",
      billingStatus: "active", billingPlan: "agency", billingInterval: "month",
    });
    await db.insert(connections).values({ siteId: other.id, platform: "shopify", status: "active", shopDomain: OTHER, secretEnc: "", capabilities: [] });
    expect((await planOf()).plan).toEqual({ state: "covered", tier: "agency", interval: "month", billingShopName: "Other Store", test: false });
  });

  it("a cancelled store is on paid time only, even while another store has a live charge", async () => {
    const OTHER = "hui-other.myshopify.com";
    await db.insert(shopifyPlanRemainders).values({ accountId: "acc1", shopDomain: SHOP, shopName: "HUI Dev Test", plan: "pro", interval: "month", endsAt: new Date("2099-01-01T00:00:00Z") });
    expect((await planOf()).plan).toMatchObject({ state: "billing", tier: "pro", paidTimeOnly: true });
    const [other] = await db.insert(sites).values({ accountId: "acc1", url: "https://other.example/", domain: "other.example" }).returning();
    await db.insert(shopifyInstallations).values({
      shopDomain: OTHER, appId: "app", status: "active", installedAt: new Date("2026-01-01T00:00:00Z"), shopName: "Other Store",
      billingStatus: "active", billingPlan: "starter", billingInterval: "month",
    });
    await db.insert(connections).values({ siteId: other.id, platform: "shopify", status: "active", shopDomain: OTHER, secretEnc: "", capabilities: [] });
    expect((await planOf()).plan).toMatchObject({ state: "billing", tier: "pro", paidTimeOnly: true });
    // A waiting downgrade: this store's own charge is still live.
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter" }).where(eq(shopifyInstallations.shopDomain, SHOP));
    const waiting = (await planOf()).plan;
    expect(waiting.paidTimeOnly).toBeUndefined();
    expect(waiting).toMatchObject({ state: "billing", tier: "pro", paidUntil: new Date("2099-01-01T00:00:00Z") });
  });

  it("a card-billed account is asked to move its plan, with its card tier and interval", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acc1", status: "active", plan: "pro", interval: "year" });
    expect((await planOf()).plan).toEqual({ state: "move_from_stripe", tier: "pro", interval: "year", billingShopName: null, test: false });
  });

  it("a beta owner, whose store HUI may already change, is never asked to choose or move a plan", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "beta-owner@example.com");
    await db.insert(user).values({ id: "acc1", name: "B", email: "beta-owner@example.com", emailVerified: true });
    const notNeeded = { state: "not_needed", tier: null, interval: null, billingShopName: null, test: false };
    expect((await planOf()).plan).toEqual(notNeeded);
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acc1", status: "active", plan: "pro", interval: "year" });
    expect((await planOf()).plan).toEqual(notNeeded);
  });

  it("an account with no plan: none", async () => {
    expect((await planOf()).plan).toEqual({ state: "none", tier: null, interval: null, billingShopName: null, test: false });
  });

  it("the summary carries no token, no Shopify id and no price", async () => {
    await db.update(shopifyInstallations).set({
      billingStatus: "active", billingPlan: "pro", billingInterval: "month",
      billingSubscriptionId: "gid://shopify/AppSubscription/1", billingPendingSubscriptionId: "gid://shopify/AppSubscription/2",
    });
    const json = JSON.stringify(await getConnectionSummary(db, siteId));
    expect(json).not.toMatch(/shpat_|shprt_|gid:\/\/|confirmation|\$\d/);
    expect(json).not.toContain(shop.store.accessToken);
  });

  it("a transient Shopify error marks nothing", async () => {
    shop.addObject({ type: "product", id: 7, handle: "bear" });
    shop.store.graphqlStatuses.push(503);
    const c = await connectorForSite(db, siteId, shop.fetch);
    await expect(c.resolve("https://shop.example/products/bear")).rejects.toMatchObject({ transient: true });
    expect((await db.select().from(shopifyInstallations))[0].status).toBe("active");
    expect((await row()).status).toBe("active");
  });
});
