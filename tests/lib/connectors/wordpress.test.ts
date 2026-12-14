import { describe, expect, it, vi } from "vitest";
import { linkedForm } from "@/lib/connectors/html-fields";
import { ConnectorError } from "@/lib/connectors/types";
import { normalizeValue } from "@/lib/connectors/values";
import { capabilitiesFor, wordpressConnector, type WordPressConn } from "@/lib/connectors/wordpress";
import { CONNECTOR_USER_AGENT, FIREWALL_MESSAGE, wpClient } from "@/lib/connectors/wp-client";
import { createSafeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { CHANGE_TYPES, type ChangeTarget, type ChangeType } from "@/lib/queue/types";
import { fakeWordPress, type FakeWordPress } from "../../helpers/fake-wp";

const SITE_LEVEL: ChangeType[] = ["robots_txt", "llms_txt", "site_tagline", "seo_template", "redirect"];
const META: ChangeType[] = ["seo_title", "meta_description", "canonical", "noindex", "schema_jsonld"];

function setup(opts: Parameters<typeof fakeWordPress>[0] = {}, over: Partial<WordPressConn> = {}) {
  const wp = fakeWordPress(opts);
  const status = {
    pluginVersion: wp.state.plugin?.version ?? null,
    seoPlugin: (wp.state.plugin?.seo ?? null) as WordPressConn["seoPlugin"],
    canManageOptions: true,
  };
  const conn: WordPressConn = {
    wpUrl: wp.origin,
    wpUser: wp.user,
    password: wp.password,
    ...status,
    capabilities: capabilitiesFor(status),
    ...over,
  };
  return { wp, conn, c: wordpressConnector(conn, wp.fetch) };
}

const target = (wp: FakeWordPress, id: number, extra: Partial<ChangeTarget> = {}): ChangeTarget => {
  const post = wp.state.posts.get(id)!;
  return { url: wp.linkOf(post), objectType: post.type, objectId: id, ...extra };
};

async function failure(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected a ConnectorError");
}

describe("wpClient", () => {
  it("sends Basic auth, never follows redirects, and stays on the connection's host", async () => {
    const { wp, conn } = setup();
    await wpClient(conn, wp.fetch).get("/wp/v2/users/me", { context: "edit" });
    expect(wp.calls[0].url).toBe("https://shop.example/wp-json/wp/v2/users/me?context=edit");
    expect(wp.calls[0].authorization).toBe(`Basic ${Buffer.from(`${wp.user}:${wp.password}`).toString("base64")}`);

    const spy = vi.fn(async () => new Response("{}", { status: 200 }));
    await wpClient(conn, spy).get("/wp/v2/users/me");
    const init = spy.mock.calls[0] as unknown as [string, { redirect: string; signal: AbortSignal }];
    expect(init[1].redirect).toBe("manual");
    expect(init[1].signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses a connection URL that is not a plain https origin", () => {
    for (const wpUrl of ["http://shop.example", "https://shop.example:8443", "https://shop.example/wp", "nope"]) {
      expect(() => wpClient({ wpUrl, wpUser: "u", password: "p" }, vi.fn())).toThrow(ConnectorError);
    }
  });

  it("refuses routes that could leave /wp-json on the site", async () => {
    const spy = vi.fn();
    const client = wpClient({ wpUrl: "https://shop.example", wpUser: "u", password: "p" }, spy);
    for (const route of ["//evil.example/x", "/wp/v2/../../x", "https://evil.example/", "/a?b=1", "/a\\b"]) {
      await failure(client.get(route));
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("maps 502, 429, network errors and timeouts to transient", async () => {
    const { wp, conn } = setup();
    for (const status of [502, 500, 429]) {
      wp.setIntercept(() => new Response("Bad Gateway", { status }));
      const err = await failure(wpClient(conn, wp.fetch).get("/wp/v2/posts"));
      expect(err.transient).toBe(true);
      expect(err.authFailed).toBe(false);
    }
    const down = await failure(wpClient(conn, async () => Promise.reject(new TypeError("fetch failed"))).get("/wp/v2/posts"));
    expect(down.transient).toBe(true);
    const timeout = await failure(
      wpClient(conn, async () => Promise.reject(new DOMException("timed out", "TimeoutError"))).get("/wp/v2/posts"),
    );
    expect(timeout.transient).toBe(true);
  });

  it("treats a coded 403 permission refusal as that request's failure, not a broken login", async () => {
    const { wp, conn } = setup();
    for (const code of ["hui_forbidden", "rest_forbidden", "rest_cannot_edit", "rest_cannot_create"]) {
      wp.setIntercept(() => wp.wpError(403, code, "Sorry, you are not allowed to do that."));
      const err = await failure(wpClient(conn, wp.fetch).post("/hui/v1/meta/1", { seo_title: "x" }));
      expect(err.authFailed).toBe(false);
      expect(err.transient).toBe(false);
      expect(err.message).toBe("WordPress didn't let that user do this.");
    }
  });

  it("treats a 403 that rejects the login as authFailed", async () => {
    const { wp, conn } = setup();
    for (const code of ["rest_not_logged_in", "rest_cannot_access", "incorrect_password", "invalid_username", "application_passwords_disabled"]) {
      wp.setIntercept(() => wp.wpError(403, code, "no"));
      expect((await failure(wpClient(conn, wp.fetch).get("/wp/v2/posts"))).authFailed).toBe(true);
    }
    wp.setIntercept(() => wp.wpError(401, "rest_forbidden", "no"));
    expect((await failure(wpClient(conn, wp.fetch).get("/wp/v2/posts"))).authFailed).toBe(true);
  });

  it("a firewall's 403 (no WordPress REST code) is not a wrong password: not authFailed, not transient, firewall copy (M3)", async () => {
    const { wp, conn } = setup();
    const blocks = [
      () => new Response("<html><title>Attention Required! | Cloudflare</title></html>", { status: 403, headers: { "content-type": "text/html" } }),
      () => new Response("", { status: 403 }),
      () => new Response("Forbidden", { status: 403, headers: { "content-type": "text/plain" } }),
      () => new Response(JSON.stringify({ message: "blocked by policy" }), { status: 403, headers: { "content-type": "application/json" } }),
      () => new Response(JSON.stringify({ code: 1020 }), { status: 403, headers: { "content-type": "application/json" } }),
    ];
    for (const block of blocks) {
      wp.setIntercept(block);
      for (const call of [() => wpClient(conn, wp.fetch).get("/wp/v2/users/me"), () => wpClient(conn, wp.fetch).post("/hui/v1/meta/1", { seo_title: "x" })]) {
        const err = await failure(call());
        expect(err.authFailed).toBe(false);
        expect(err.transient).toBe(false);
        expect(err.message).toBe(FIREWALL_MESSAGE);
      }
    }
    expect(FIREWALL_MESSAGE).toContain("A firewall or security plugin may be blocking HUI.");
  });

  it("every request names HUI in its User-Agent, public files included (M3)", async () => {
    const seen: (string | undefined)[] = [];
    const fetch: FetchLike = async (_url, init) => {
      seen.push(init?.headers?.["User-Agent"]);
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    const { conn } = setup();
    const client = wpClient(conn, fetch);
    await client.get("/wp/v2/posts");
    await client.post("/hui/v1/meta/1", { seo_title: "x" });
    await client.del("/hui/v1/redirects");
    await client.getPublic("/robots.txt");
    expect(seen).toEqual(Array(4).fill("HUI-Connector/1.1 (+https://huiformula.com)"));
    expect(CONNECTOR_USER_AGENT).toBe("HUI-Connector/1.1 (+https://huiformula.com)");
  });

  it("maps a rejected password to authFailed with the exact copy", async () => {
    const { wp, conn } = setup();
    const bad = await failure(wpClient({ ...conn, password: "wrong pass word" }, wp.fetch).get("/wp/v2/posts"));
    expect(bad.authFailed).toBe(true);
    expect(bad.transient).toBe(false);
    expect(bad.message).toBe("WordPress didn't accept that username and application password.");
  });

  it("refuses a redirect with the exact copy and does not follow it", async () => {
    const { wp, conn } = setup();
    wp.setIntercept(() => new Response(null, { status: 301, headers: { location: "https://evil.example/wp-json/" } }));
    const err = await failure(wpClient(conn, wp.fetch).get("/wp/v2/posts"));
    expect(err.message).toBe("WordPress redirected; check the site address.");
    expect(err.transient).toBe(false);
    expect(wp.calls).toHaveLength(1);
  });

  it("refuses a private address without sending anything", async () => {
    const { conn } = setup();
    const sent = vi.fn();
    const fetch = createSafeFetch({ resolve: async () => ["10.0.0.5"], fetchImpl: sent });
    const err = await failure(wpClient(conn, fetch).get("/wp/v2/posts"));
    expect(err.transient).toBe(false);
    expect(err.message).toBe("HUI can't connect to that address.");
    expect(sent).not.toHaveBeenCalled();
  });

  it("never puts the password in an error, even when WordPress echoes it", async () => {
    const { wp, conn } = setup();
    const token = Buffer.from(`${wp.user}:${wp.password}`).toString("base64");
    for (const status of [400, 401, 403, 409, 500]) {
      wp.setIntercept(() => wp.wpError(status, "hui_invalid_x", `bad ${wp.password} Basic ${token}`));
      const err = await failure(wpClient(conn, wp.fetch).post("/hui/v1/meta/1", { seo_title: "x" }));
      expect(err.message).not.toContain(wp.password);
      expect(err.message).not.toContain(token);
      expect(JSON.stringify(err)).not.toContain(wp.password);
    }
  });
});

describe("capabilitiesFor / supports", () => {
  it("offers only content types without the plugin", () => {
    const { c } = setup({ plugin: null });
    for (const type of META) expect(c.supports(type)).toBe(false);
    expect(c.supports("slug_change")).toBe(false);
    for (const type of ["image_alt", "broken_link_fix", "content_edit", "faq_section", "summary_block", "internal_link", "excerpt", "post_terms"] as ChangeType[]) {
      expect(c.supports(type)).toBe(true);
    }
  });

  it("offers every type to an Administrator with plugin 1.1.0 and Yoast", () => {
    const { c } = setup();
    for (const type of CHANGE_TYPES) expect(c.supports(type)).toBe(true);
    // Site-level types need a whole-site target, not a page.
    for (const type of SITE_LEVEL) expect(c.supports(type, { url: "https://shop.example/a/", objectType: "post", objectId: 1 })).toBe(false);
  });

  it("does not offer noindex on AIOSEO sites", () => {
    const { c, conn } = setup({ plugin: { version: "1.1.0", seo: "aioseo" } });
    expect(conn.capabilities).not.toContain("noindex");
    expect(c.supports("noindex")).toBe(false);
    expect(c.supports("seo_title")).toBe(true);
    // Even a stale capabilities list can't turn it on.
    const stale = wordpressConnector({ ...conn, capabilities: [...conn.capabilities, "noindex"] }, vi.fn());
    expect(stale.supports("noindex")).toBe(false);
  });

  it("needs plugin 1.1.0 for slug changes (redirects endpoint)", () => {
    expect(setup({ plugin: { version: "1.0.0", seo: "yoast" } }).c.supports("slug_change")).toBe(false);
    expect(setup({ plugin: { version: "1.2.0", seo: "yoast" } }).c.supports("slug_change")).toBe(true);
  });

  it("supports nothing on an unmapped target, and terms only on posts", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 5, slug: "about", type: "page" });
    const unmapped: ChangeTarget = { url: "https://shop.example/x/", objectType: null, objectId: null };
    expect(c.supports("seo_title", unmapped)).toBe(false);
    expect(c.supports("post_terms", target(wp, 5))).toBe(false);
    expect(c.supports("excerpt", target(wp, 5))).toBe(true);
    expect(await c.read("seo_title", unmapped)).toMatchObject({ ok: false, transient: false });
    await failure(c.write!("seo_title", unmapped, "x"));
    expect(wp.calls).toHaveLength(0);
  });
});

describe("resolve", () => {
  it("maps a URL to the post whose link matches exactly (trailing slash ignored)", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "best-grinders" });
    expect(await c.resolve("https://shop.example/best-grinders")).toEqual({
      url: "https://shop.example/best-grinders",
      objectType: "post",
      objectId: 11,
    });
    expect(await c.resolve("https://shop.example/best-grinders/")).toMatchObject({ objectType: "post", objectId: 11 });
    const lookups = wp.calls.filter((call) => call.url.includes("slug=best-grinders"));
    expect(lookups[0].url).toContain("/wp-json/wp/v2/posts?");
    expect(lookups[0].url).toContain("context=edit");
    expect(lookups[0].url).toContain(`_fields=${encodeURIComponent("id,link,type,slug")}`);
  });

  it("maps pages, including nested ones", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 20, slug: "team", type: "page", permalink: "/about/%slug%/" });
    expect(await c.resolve("https://shop.example/about/team/")).toMatchObject({ objectType: "page", objectId: 20 });
  });

  it("leaves a slug collision unmapped", async () => {
    const { c, wp } = setup();
    // Same slug, but neither lives at the asked URL.
    wp.addPost({ id: 30, slug: "pricing", permalink: "/blog/%slug%/" });
    wp.addPost({ id: 31, slug: "pricing", type: "page", permalink: "/old/%slug%/" });
    expect(await c.resolve("https://shop.example/pricing/")).toEqual({
      url: "https://shop.example/pricing/",
      objectType: null,
      objectId: null,
    });
    // Two objects claiming the same link: ambiguous, so unmapped.
    wp.addPost({ id: 32, slug: "dup" });
    wp.addPost({ id: 33, slug: "dup", type: "page" });
    expect(await c.resolve("https://shop.example/dup/")).toMatchObject({ objectType: null, objectId: null });
  });

  it("picks the page with the exact link when two pages share a slug", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 40, slug: "faq", type: "page", permalink: "/products/%slug%/" });
    wp.addPost({ id: 41, slug: "faq", type: "page", permalink: "/support/%slug%/" });
    expect(await c.resolve("https://shop.example/support/faq/")).toMatchObject({ objectType: "page", objectId: 41 });
  });

  it("resolves the front page through settings.page_on_front", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 50, slug: "home", type: "page" });
    wp.state.pageOnFront = 50;
    expect(await c.resolve("https://shop.example/")).toEqual({
      url: "https://shop.example/",
      objectType: "page",
      objectId: 50,
    });
    expect(wp.calls[0].path).toBe("/wp-json/wp/v2/settings");
  });

  it("leaves the front page unmapped when it lists posts or settings can't be read", async () => {
    const posts = setup();
    expect(await posts.c.resolve("https://shop.example/")).toMatchObject({ objectType: null, objectId: null });
    const editor = setup({ caps: { manage_options: false } });
    editor.wp.addPost({ id: 50, slug: "home", type: "page" });
    editor.wp.state.pageOnFront = 50;
    expect(await editor.c.resolve("https://shop.example/")).toMatchObject({ objectType: null, objectId: null });
  });

  it("does not ask WordPress about another host or a URL with a query", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "best-grinders" });
    expect(await c.resolve("https://evil.example/best-grinders/")).toMatchObject({ objectType: null, objectId: null });
    expect(await c.resolve("https://shop.example/best-grinders/?p=2")).toMatchObject({ objectType: null });
    expect(await c.resolve("not a url")).toMatchObject({ objectType: null });
    expect(wp.calls).toHaveLength(0);
  });

  it("throws (transient) rather than calling a page unmapped when WordPress is down", async () => {
    const { c, wp } = setup();
    wp.setIntercept(() => new Response("x", { status: 502 }));
    expect((await failure(c.resolve("https://shop.example/a/"))).transient).toBe(true);
  });
});

describe("plugin meta types", () => {
  it("reads and writes title, description, canonical and JSON-LD, and clears them with null", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    const t = target(wp, 11);
    const jsonld = '{"@context":"https://schema.org","@type":"Article","headline":"Hi"}';
    const cases: [ChangeType, string, keyof ReturnType<typeof metaOf>][] = [
      ["seo_title", "Best Coffee Grinders 2026", "seo_title"],
      ["meta_description", "A short description.", "meta_description"],
      ["canonical", "https://shop.example/a/", "canonical"],
      ["schema_jsonld", jsonld, "jsonld"],
    ];
    function metaOf() {
      return wp.state.meta.get(11)!;
    }
    for (const [type, value, field] of cases) {
      expect(await c.read(type, t)).toEqual({ ok: true, value: null });
      await c.write!(type, t, value);
      expect(metaOf()[field]).toBe(value);
      const read = await c.read(type, t);
      expect(read.ok && normalizeValue(type, read.value)).toBe(normalizeValue(type, value));
      await c.write!(type, t, null);
      expect(metaOf()[field]).toBeNull();
      expect(await c.read(type, t)).toEqual({ ok: true, value: null });
    }
    expect(wp.writes().every((call) => call.path === "/wp-json/hui/v1/meta/11")).toBe(true);
  });

  it("writes noindex as true / false / null", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    const t = target(wp, 11);
    expect(await c.read("noindex", t)).toEqual({ ok: true, value: null });
    await c.write!("noindex", t, "noindex");
    expect(wp.state.meta.get(11)!.noindex).toBe(true);
    expect(await c.read("noindex", t)).toEqual({ ok: true, value: "noindex" });
    await c.write!("noindex", t, "index");
    expect(wp.state.meta.get(11)!.noindex).toBe(false);
    expect(await c.read("noindex", t)).toEqual({ ok: true, value: "index" });
    await c.write!("noindex", t, null);
    expect(wp.state.meta.get(11)!.noindex).toBeNull();
    expect(wp.writes().at(-1)!.body).toEqual({ noindex: null });
    await failure(c.write!("noindex", t, "nofollow"));
  });

  it("fails and restores the old value when WordPress stores something else", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    wp.state.meta.set(11, { seo_title: "Old title", meta_description: null, canonical: null, noindex: null, jsonld: null });
    wp.setMangle((field, value) => (value === "100%bad coffee" ? "100 coffee" : value));
    const err = await failure(c.write!("seo_title", target(wp, 11), "100%bad coffee"));
    expect(err.transient).toBe(false);
    expect(err.message).toContain("different");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Old title");
  });

  it("refuses unsafe values before sending anything", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    const t = target(wp, 11);
    await failure(c.write!("seo_title", t, "<b>Bold</b> title"));
    await failure(c.write!("seo_title", t, "x".repeat(301)));
    await failure(c.write!("canonical", t, "javascript:alert(1)"));
    await failure(c.write!("schema_jsonld", t, '{"@context":"https://schema.org","@type":"Recipe"}'));
    await failure(c.write!("schema_jsonld", t, "not json"));
    expect(wp.writes()).toHaveLength(0);
  });

  it("explains a canonical/noindex refusal for a low-privilege user without flagging the login", async () => {
    const { c, wp } = setup({ caps: { edit_others_posts: false } });
    wp.addPost({ id: 11, slug: "a" });
    const err = await failure(c.write!("canonical", target(wp, 11), "https://shop.example/a/"));
    expect(err.authFailed).toBe(false);
    expect(err.transient).toBe(false);
    expect(err.message).toBe(
      "That WordPress user can't change canonical or noindex settings. Use an Administrator or Editor account.",
    );
  });

  it("reports transient and auth failures from reads", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    wp.setIntercept(() => new Response("x", { status: 502 }));
    expect(await c.read("seo_title", target(wp, 11))).toMatchObject({ ok: false, transient: true });
    wp.setIntercept(() => wp.wpError(401, "rest_not_logged_in", "no"));
    expect((await failure(c.read("seo_title", target(wp, 11)))).authFailed).toBe(true);
  });

  it("refuses to touch a post whose address no longer matches the target", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 11, slug: "a" });
    const stale = { ...target(wp, 11), url: "https://shop.example/something-else/" };
    expect(await c.read("seo_title", stale)).toMatchObject({ ok: false, transient: false });
    await failure(c.write!("seo_title", stale, "New"));
    await failure(c.write!("faq_section", stale, "<p>Hi</p>"));
    expect(wp.writes()).toHaveLength(0);
  });
});

describe("content types", () => {
  const IMG = "https://shop.example/wp-content/uploads/grinder.jpg";
  const CONTENT = [
    "<!-- wp:paragraph -->",
    '<p>Intro about burr grinders and a <a href="https://dead.example/gone">dead resource</a>.</p>',
    "<!-- /wp:paragraph -->",
    "",
    "<!-- wp:image -->",
    `<figure class="wp-block-image"><img src="/wp-content/uploads/grinder.jpg"/></figure>`,
    "<!-- /wp:image -->",
    "",
    "<!-- wp:heading -->",
    '<h2 class="wp-block-heading">Care</h2>',
    "<!-- /wp:heading -->",
    "",
    "<!-- wp:paragraph -->",
    "<p>Clean it weekly.</p>",
    "<!-- /wp:paragraph -->",
  ].join("\n");

  function withPost() {
    const s = setup();
    s.wp.addPost({ id: 11, slug: "grinders", content: CONTENT });
    return { ...s, t: (extra: Partial<ChangeTarget> = {}) => target(s.wp, 11, extra), post: s.wp.state.posts.get(11)! };
  }

  it("image_alt: reads null without an alt, writes it, resolving the src against the site", async () => {
    const { c, t, post } = withPost();
    const tt = t({ imageSrc: IMG });
    expect(await c.read("image_alt", tt)).toEqual({ ok: true, value: null });
    await c.write!("image_alt", tt, 'A "burr" grinder');
    expect(post.content).toBe(CONTENT.replace("<img src=", '<img alt="A &quot;burr&quot; grinder" src='));
    expect(await c.read("image_alt", tt)).toEqual({ ok: true, value: 'A "burr" grinder' });
    expect(await c.read("image_alt", t({ imageSrc: "https://shop.example/nope.jpg" }))).toMatchObject({ ok: false });
    await failure(c.write!("image_alt", t({ imageSrc: "https://shop.example/nope.jpg" }), "x"));
  });

  it("image_alt: undoing back to no alt removes the attribute instead of leaving alt=\"\"", async () => {
    const { c, t, post } = withPost();
    const tt = t({ imageSrc: IMG });
    await c.write!("image_alt", tt, "A burr grinder");
    await c.write!("image_alt", tt, null);
    expect(post.content).toBe(CONTENT);
    expect(await c.read("image_alt", tt)).toEqual({ ok: true, value: null });
    // An image that had a deliberate empty alt keeps it.
    await c.write!("image_alt", tt, "");
    expect(post.content).toBe(CONTENT.replace("<img src=", '<img alt="" src='));
  });

  it("broken_link_fix: unwraps the link and can put it back", async () => {
    const { c, t, post } = withPost();
    const tt = t({ linkHref: "https://dead.example/gone", anchorText: "dead resource" });
    const linked = linkedForm("dead resource", "https://dead.example/gone");
    expect(await c.read("broken_link_fix", tt)).toEqual({ ok: true, value: linked });
    await c.write!("broken_link_fix", tt, "dead resource");
    expect(post.content).toBe(CONTENT.replace('<a href="https://dead.example/gone">dead resource</a>', "dead resource"));
    expect(await c.read("broken_link_fix", tt)).toEqual({ ok: true, value: "dead resource" });
    await c.write!("broken_link_fix", tt, linked);
    expect(post.content).toBe(CONTENT);
    await failure(c.write!("broken_link_fix", tt, "some other text"));
  });

  it("internal_link: links the phrase once and unlinks it on undo", async () => {
    const { c, t, post } = withPost();
    const tt = t({ anchorText: "burr grinders", linkTo: "https://shop.example/burr/" });
    const linked = linkedForm("burr grinders", "https://shop.example/burr/");
    expect(await c.read("internal_link", tt)).toEqual({ ok: true, value: "burr grinders" });
    await c.write!("internal_link", tt, linked);
    expect(post.content).toBe(CONTENT.replace("burr grinders", linked));
    expect(await c.read("internal_link", tt)).toEqual({ ok: true, value: linked });
    await c.write!("internal_link", tt, "burr grinders");
    expect(post.content).toBe(CONTENT);
    await failure(c.write!("internal_link", t({ anchorText: "burr grinders", linkTo: "https://evil.example/" }), linkedForm("burr grinders", "https://evil.example/")));
    expect(post.content).toBe(CONTENT);
  });

  it("content_edit: replaces one section and leaves the rest byte-identical", async () => {
    const { c, t, post } = withPost();
    const tt = t({ sectionHeading: "Care" });
    const before = await c.read("content_edit", tt);
    expect(before.ok && before.value).toContain("<p>Clean it weekly.</p>");
    await c.write!("content_edit", tt, "<p>Brush the burrs after each use.</p>");
    expect(post.content.startsWith(CONTENT.slice(0, CONTENT.indexOf("<!-- /wp:heading -->")))).toBe(true);
    expect(post.content).toContain("<!-- wp:paragraph -->\n<p>Brush the burrs after each use.</p>\n<!-- /wp:paragraph -->");
    expect(post.content).not.toContain("Clean it weekly");
    // Undo: writing the stored pre-change value brings the section back.
    await c.write!("content_edit", tt, before.ok ? before.value : null);
    const after = await c.read("content_edit", tt);
    expect(after.ok && normalizeValue("content_edit", after.value)).toBe(
      normalizeValue("content_edit", before.ok ? before.value : null),
    );
    await failure(c.write!("content_edit", t({ sectionHeading: "Missing" }), "<p>x</p>"));
  });

  it("content_edit: an empty section is never changed (it could not be undone)", async () => {
    const { c, wp, t, post } = withPost();
    post.content = `${CONTENT}\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Empty</h2>\n<!-- /wp:heading -->`;
    const original = post.content;
    const tt = t({ sectionHeading: "Empty" });
    // The applier reads before every write; a failed read means nothing is applied.
    expect(await c.read("content_edit", tt)).toMatchObject({ ok: false, transient: false });
    await failure(c.write!("content_edit", tt, null));
    await failure(c.write!("content_edit", tt, ""));
    expect(post.content).toBe(original);
    expect(wp.writes()).toHaveLength(0);
  });

  it("content_edit: refuses a value it could only write by dropping markup", async () => {
    const { c, t, post } = withPost();
    const err = await failure(
      c.write!("content_edit", t({ sectionHeading: "Care" }), '<p>Clean it.</p><figure><img src="/x.jpg"></figure>'),
    );
    expect(err.transient).toBe(false);
    expect(post.content).toBe(CONTENT);
  });

  it("faq_section and summary_block: add, replace, read and remove the HUI block", async () => {
    const { c, t, post } = withPost();
    for (const type of ["faq_section", "summary_block"] as const) {
      expect(await c.read(type, t())).toEqual({ ok: true, value: null });
      await c.write!(type, t(), "<h3>Why?</h3><p>Because.</p>");
      const read = await c.read(type, t());
      expect(read.ok && normalizeValue(type, read.value)).toBe("<h3>Why?</h3><p>Because.</p>");
      await c.write!(type, t(), "<p>Shorter.</p>");
      const again = await c.read(type, t());
      expect(again.ok && normalizeValue(type, again.value)).toBe("<p>Shorter.</p>");
      await c.write!(type, t(), null);
      expect(post.content).toBe(CONTENT);
    }
  });

  it("keeps an edit made in WordPress between HUI's read and its write", async () => {
    const { c, t, post } = withPost();
    const tt = t({ imageSrc: IMG });
    expect(await c.read("image_alt", tt)).toEqual({ ok: true, value: null });
    // The owner edits another paragraph in wp-admin after HUI read the post.
    post.content = post.content.replace("Clean it weekly.", "Clean it weekly. Owner's new sentence.");
    await c.write!("image_alt", tt, "Burr grinder");
    expect(post.content).toContain("Owner's new sentence.");
    expect(post.content).toContain('<img alt="Burr grinder" src=');
    // And one more through a different transform.
    post.content = post.content.replace("Intro about", "Updated intro about");
    await c.write!("faq_section", t(), "<p>Q and A</p>");
    expect(post.content).toContain("Updated intro about");
    expect(post.content).toContain("Owner's new sentence.");
  });

  it("re-reads content.raw inside every content write", async () => {
    const { c, wp, t } = withPost();
    await c.write!("faq_section", t(), "<p>Q and A</p>");
    const methods = wp.calls.map((call) => `${call.method} ${call.path}`);
    expect(methods).toEqual(["GET /wp-json/wp/v2/posts/11", "POST /wp-json/wp/v2/posts/11"]);
    expect(wp.calls[0].url).toContain("context=edit");
    expect(Object.keys(wp.calls[1].body!)).toEqual(["content"]);
  });

  it("puts the content back and fails when WordPress stores something else", async () => {
    const { c, wp, t, post } = withPost();
    let posts = 0;
    wp.setIntercept((call) => {
      if (call.method === "POST" && posts++ === 0) {
        post.content = "<p>filtered by a security plugin</p>";
        return wp.json(200, { id: 11, link: wp.linkOf(post), slug: post.slug, content: { raw: post.content } });
      }
      return undefined;
    });
    const err = await failure(c.write!("faq_section", t(), "<p>Q and A</p>"));
    expect(err.message).toContain("different");
    expect(post.content).toBe(CONTENT);
  });

  it("502 during a content write is transient and changes nothing", async () => {
    const { c, wp, t, post } = withPost();
    wp.setIntercept((call) => (call.method === "POST" ? new Response("x", { status: 502 }) : undefined));
    expect((await failure(c.write!("faq_section", t(), "<p>Q</p>"))).transient).toBe(true);
    expect(post.content).toBe(CONTENT);
  });
});

describe("excerpt", () => {
  it("reads, writes and clears excerpt.raw", async () => {
    const { c, wp } = setup();
    const post = wp.addPost({ id: 11, slug: "a" });
    const t = target(wp, 11);
    expect(await c.read("excerpt", t)).toEqual({ ok: true, value: null });
    await c.write!("excerpt", t, "A quick guide to grinders.");
    expect(post.excerpt).toBe("A quick guide to grinders.");
    expect(await c.read("excerpt", t)).toEqual({ ok: true, value: "A quick guide to grinders." });
    expect(wp.writes()[0].body).toEqual({ excerpt: "A quick guide to grinders." });
    await c.write!("excerpt", t, null);
    expect(post.excerpt).toBe("");
    await failure(c.write!("excerpt", t, "<script>x</script>hello"));
  });
});

describe("post_terms", () => {
  function withTerms() {
    const s = setup();
    s.wp.state.categories.set(2, "Coffee Gear");
    s.wp.state.categories.set(3, "Brewing & Beans");
    s.wp.state.tags.set(10, "grinders");
    const post = s.wp.addPost({ id: 11, slug: "a", categories: [1], tags: [10] });
    return { ...s, post, t: target(s.wp, 11) };
  }

  it("reads names", async () => {
    const { c, t } = withTerms();
    const read = await c.read("post_terms", t);
    expect(read.ok && JSON.parse(read.value!)).toEqual({ categories: ["Uncategorized"], tags: ["grinders"] });
  });

  it("writes existing categories by name, creates missing tags, and undoes", async () => {
    const { c, wp, post, t } = withTerms();
    const before = await c.read("post_terms", t);
    await c.write!("post_terms", t, JSON.stringify({ categories: ["coffee gear", "Brewing & Beans"], tags: ["Grinders", "Burr"] }));
    expect(post.categories).toEqual([2, 3]);
    expect(post.tags).toHaveLength(2);
    expect(post.tags).toContain(10);
    const burr = post.tags.find((id) => id !== 10)!;
    expect(wp.state.tags.get(burr)).toBe("Burr");
    const read = await c.read("post_terms", t);
    expect(read.ok && normalizeValue("post_terms", read.value)).toBe(
      normalizeValue("post_terms", JSON.stringify({ categories: ["Brewing & Beans", "Coffee Gear"], tags: ["burr", "grinders"] })),
    );
    await c.write!("post_terms", t, before.ok ? before.value : null);
    expect(post.categories).toEqual([1]);
    expect(post.tags).toEqual([10]);
  });

  it("never creates a category", async () => {
    const { c, wp, post, t } = withTerms();
    const err = await failure(c.write!("post_terms", t, JSON.stringify({ categories: ["Brand New"], tags: [] })));
    expect(err.message).toContain("Brand New");
    expect(post.categories).toEqual([1]);
    expect(wp.writes()).toHaveLength(0);
  });

  it("refuses malformed values and an empty category list", async () => {
    const { c, wp, t } = withTerms();
    for (const value of ["nope", "[1,2]", '{"categories":[]}', '{"categories":[1]}', '{"tags":["<b>x</b>"]}', "{}"]) {
      await failure(c.write!("post_terms", t, value));
    }
    await failure(c.write!("post_terms", t, null));
    expect(wp.writes()).toHaveLength(0);
  });
});

describe("slug_change", () => {
  function withPost(opts: Parameters<typeof fakeWordPress>[0] = {}) {
    const s = setup(opts);
    const post = s.wp.addPost({ id: 11, slug: "old-grinders", permalink: "/guides/%slug%/" });
    return { ...s, post, t: target(s.wp, 11) };
  }

  it("changes the slug and redirects the old path to the new URL", async () => {
    const { c, wp, post, t } = withPost();
    expect(await c.read("slug_change", t)).toEqual({ ok: true, value: "old-grinders" });
    await c.write!("slug_change", t, "best-burr-grinders");
    expect(post.slug).toBe("best-burr-grinders");
    expect([...wp.state.redirects]).toEqual([["/guides/old-grinders", "https://shop.example/guides/best-burr-grinders/"]]);
    // The applier reads back with the same (old-URL) target.
    expect(await c.read("slug_change", t)).toEqual({ ok: true, value: "best-burr-grinders" });
  });

  it("undo restores the slug and removes that redirect", async () => {
    const { c, wp, post, t } = withPost();
    wp.state.redirects.set("/other", "https://shop.example/somewhere/");
    await c.write!("slug_change", t, "best-burr-grinders");
    await c.write!("slug_change", t, "old-grinders");
    expect(post.slug).toBe("old-grinders");
    expect([...wp.state.redirects.keys()]).toEqual(["/other"]);
  });

  it("puts the slug back when the redirect can't be saved", async () => {
    const { c, wp, post, t } = withPost();
    // An earlier redirect already points at the path we are about to retire: a chain, 409.
    wp.state.redirects.set("/ancient", "https://shop.example/guides/old-grinders/");
    const err = await failure(c.write!("slug_change", t, "best-burr-grinders"));
    expect(err.transient).toBe(false);
    expect(err.message).toContain("Another redirect already points to this path");
    expect(post.slug).toBe("old-grinders");
    expect(wp.state.redirects.size).toBe(1);
  });

  it("finishes the redirect on retry when the slug was saved but the reply was lost", async () => {
    const { c, wp, post, t } = withPost();
    let lost = false;
    wp.setIntercept((call) => {
      if (call.method === "POST" && call.path === "/wp-json/wp/v2/posts/11" && !lost) {
        lost = true;
        post.slug = String(call.body!.slug); // WordPress saved it…
        throw new TypeError("socket hang up"); // …but the reply never arrived.
      }
      return undefined;
    });
    expect((await failure(c.write!("slug_change", t, "best-burr-grinders"))).transient).toBe(true);
    expect(post.slug).toBe("best-burr-grinders");
    expect(wp.state.redirects.size).toBe(0);
    await c.write!("slug_change", t, "best-burr-grinders");
    expect([...wp.state.redirects]).toEqual([["/guides/old-grinders", "https://shop.example/guides/best-burr-grinders/"]]);
    // Repeating it again changes nothing.
    await c.write!("slug_change", t, "best-burr-grinders");
    expect(wp.state.redirects.size).toBe(1);
    expect(post.slug).toBe("best-burr-grinders");
  });

  it("on that retry, puts the old slug back when the redirect is refused", async () => {
    const { c, wp, post, t } = withPost();
    post.slug = "best-burr-grinders"; // saved by a lost first attempt
    wp.state.redirects.set("/ancient", "https://shop.example/guides/old-grinders/");
    const err = await failure(c.write!("slug_change", t, "best-burr-grinders"));
    expect(err.transient).toBe(false);
    expect(post.slug).toBe("old-grinders");
    expect(wp.state.redirects.size).toBe(1);
  });

  it("finishes removing the redirect on retry when an undo's deletion was lost", async () => {
    const { c, wp, post, t } = withPost();
    await c.write!("slug_change", t, "best-burr-grinders");
    wp.setIntercept((call) => (call.method === "DELETE" ? new Response("x", { status: 502 }) : undefined));
    expect((await failure(c.write!("slug_change", t, "old-grinders"))).transient).toBe(true);
    expect(post.slug).toBe("old-grinders");
    expect(wp.state.redirects.size).toBe(1);
    wp.setIntercept(null);
    await c.write!("slug_change", t, "old-grinders");
    expect(post.slug).toBe("old-grinders");
    expect(wp.state.redirects.size).toBe(0);
  });

  it("puts the slug back when WordPress picks a different slug", async () => {
    const { c, wp, post, t } = withPost();
    wp.addPost({ id: 12, slug: "taken-slug" });
    await failure(c.write!("slug_change", t, "taken-slug"));
    expect(post.slug).toBe("old-grinders");
    expect(wp.state.redirects.size).toBe(0);
  });

  it("refuses bad slugs, the front page and addresses that don't end in the slug", async () => {
    const { c, wp, t } = withPost();
    await failure(c.write!("slug_change", t, "Not A Slug!"));
    await failure(c.write!("slug_change", t, null));
    wp.addPost({ id: 50, slug: "home", type: "page" });
    wp.state.pageOnFront = 50;
    await failure(c.write!("slug_change", target(wp, 50), "new-home"));
    expect(wp.writes()).toHaveLength(0);
  });

  it("refuses when the target is neither the current nor the restored address", async () => {
    const { c, wp, t } = withPost();
    await failure(c.write!("slug_change", { ...t, url: "https://shop.example/guides/unrelated/" }, "best-burr-grinders"));
    expect(wp.writes()).toHaveLength(0);
  });
});
