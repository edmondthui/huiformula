import { describe, expect, it } from "vitest";
import { ConnectorError } from "@/lib/connectors/types";
import {
  capabilitiesFor,
  sitemapLines,
  SITE_LEVEL_TYPES,
  wordpressConnector,
  type WordPressConn,
} from "@/lib/connectors/wordpress";
import { siteTarget, targetKey, type ChangeTarget, type ChangeType } from "@/lib/queue/types";
import { DEFAULT_ROBOTS, fakeWordPress, type FakeWpOptions } from "../../helpers/fake-wp";

type Status = Parameters<typeof capabilitiesFor>[0];

function setup(opts: FakeWpOptions = {}, over: Partial<Status> = {}) {
  const wp = fakeWordPress(opts);
  const status: Status = {
    pluginVersion: wp.state.plugin?.version ?? null,
    seoPlugin: (wp.state.plugin?.seo ?? null) as WordPressConn["seoPlugin"],
    canManageOptions: wp.state.caps.manage_options,
    physicalRobotsTxt: false,
    physicalLlmsTxt: false,
    ...over,
  };
  const conn: WordPressConn = {
    wpUrl: wp.origin,
    wpUser: wp.user,
    password: wp.password,
    seoPlugin: status.seoPlugin,
    pluginVersion: status.pluginVersion,
    canManageOptions: status.canManageOptions,
    capabilities: capabilitiesFor(status),
  };
  return { wp, conn, c: wordpressConnector(conn, wp.fetch) };
}

const site = (): ChangeTarget => siteTarget("https://shop.example/");
const redirectTarget = (fromPath: string): ChangeTarget => ({ ...site(), fromPath });
const template = (templateKey: "post" | "page"): ChangeTarget => ({ ...site(), templateKey });

async function failure(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected a ConnectorError");
}

const SITE_WIDE_ADMIN: ChangeType[] = ["robots_txt", "llms_txt", "site_tagline", "seo_template"];

describe("capabilities for site-level types", () => {
  it("offers every site-level type to an administrator with plugin 1.1.0 and Yoast", () => {
    const { c, conn } = setup();
    for (const type of SITE_LEVEL_TYPES) {
      expect(conn.capabilities).toContain(type);
      expect(c.supports(type)).toBe(true);
    }
  });

  it("gives an Editor (no manage_options) redirects only", () => {
    const { c, conn } = setup({ caps: { manage_options: false } });
    expect(conn.canManageOptions).toBe(false);
    for (const type of SITE_WIDE_ADMIN) expect(c.supports(type)).toBe(false);
    expect(c.supports("redirect")).toBe(true);
    // A capabilities list that claims more can't turn them on.
    const stale = wordpressConnector({ ...conn, capabilities: [...conn.capabilities, ...SITE_WIDE_ADMIN] }, setup().wp.fetch);
    for (const type of SITE_WIDE_ADMIN) expect(stale.supports(type)).toBe(false);
  });

  it("leaves robots.txt and llms.txt out when a real file is in the site root", () => {
    expect(setup({}, { physicalRobotsTxt: true }).c.supports("robots_txt")).toBe(false);
    expect(setup({}, { physicalRobotsTxt: true }).c.supports("llms_txt")).toBe(true);
    expect(setup({}, { physicalLlmsTxt: true }).c.supports("llms_txt")).toBe(false);
  });

  it("needs plugin 1.1.0 for robots.txt, llms.txt, redirects and templates", () => {
    const { c } = setup({ plugin: { version: "1.0.0", seo: "yoast" } });
    for (const type of ["robots_txt", "llms_txt", "redirect", "seo_template"] as ChangeType[]) {
      expect(c.supports(type)).toBe(false);
    }
  });

  it("offers the tagline (core settings) to an administrator whatever the plugin", () => {
    expect(setup({ plugin: { version: "1.0.0", seo: "yoast" } }).c.supports("site_tagline")).toBe(true);
    expect(setup({ plugin: null }).c.supports("site_tagline")).toBe(true);
    expect(setup({ plugin: null }).c.supports("redirect")).toBe(false);
  });

  it("offers title templates only with Yoast or Rank Math", () => {
    expect(setup({ plugin: { version: "1.1.0", seo: "rankmath" } }).c.supports("seo_template")).toBe(true);
    expect(setup({ plugin: { version: "1.1.0", seo: "aioseo" } }).c.supports("seo_template")).toBe(false);
    expect(setup({ plugin: { version: "1.1.0", seo: "none" } }).c.supports("seo_template")).toBe(false);
  });

  it("needs a whole-site target on this host; redirects a path; templates a key", () => {
    const { c, wp } = setup();
    wp.addPost({ id: 1, slug: "hello" });
    const post: ChangeTarget = { url: "https://shop.example/hello/", objectType: "post", objectId: 1 };
    expect(c.supports("robots_txt", site())).toBe(true);
    expect(c.supports("robots_txt", post)).toBe(false);
    expect(c.supports("robots_txt", siteTarget("https://other.example/"))).toBe(false);
    expect(c.supports("site_tagline", siteTarget("https://www.shop.example/"))).toBe(true);
    expect(c.supports("redirect", site())).toBe(false);
    expect(c.supports("redirect", redirectTarget("/old-page"))).toBe(true);
    for (const bad of ["old", "//evil.example/x", "/a?b=1", "/a#b", "https://shop.example/x", "/"]) {
      expect(c.supports("redirect", redirectTarget(bad))).toBe(false);
    }
    expect(c.supports("seo_template", site())).toBe(false);
    expect(c.supports("seo_template", template("page"))).toBe(true);
    expect(c.supports("seo_title", site())).toBe(false);
  });

  it("site targets key per type (Task 4's targetKey)", () => {
    expect(targetKey(site(), "robots_txt")).toBe("site:robots_txt");
    expect(targetKey(redirectTarget("/old"), "redirect")).toBe("site:redirect|from:/old");
  });
});

describe("redirect", () => {
  it("reads the destination or null, writes, and undoes by deleting", async () => {
    const { c, wp } = setup();
    const t = redirectTarget("/old-page/");
    expect(await c.read("redirect", t)).toEqual({ ok: true, value: null });

    await c.write!("redirect", t, "https://shop.example/new-page/");
    expect(wp.state.redirects.get("/old-page")).toBe("https://shop.example/new-page/");
    expect(await c.read("redirect", t)).toEqual({ ok: true, value: "https://shop.example/new-page/" });

    await c.write!("redirect", t, null);
    expect(wp.state.redirects.has("/old-page")).toBe(false);
    const del = wp.writes().at(-1)!;
    expect(del.method).toBe("DELETE");
    expect(del.url).toBe("https://shop.example/wp-json/hui/v1/redirects?from=%2Fold-page");
    expect(await c.read("redirect", t)).toEqual({ ok: true, value: null });
  });

  it("undo to an earlier destination writes it back", async () => {
    const { c, wp } = setup();
    wp.state.redirects.set("/old", "https://shop.example/a/");
    await c.write!("redirect", redirectTarget("/old"), "https://shop.example/b/");
    await c.write!("redirect", redirectTarget("/old"), "https://shop.example/a/");
    expect(wp.state.redirects.get("/old")).toBe("https://shop.example/a/");
  });

  it("maps the plugin's 409 conflicts to readable, non-transient failures", async () => {
    const { c, wp } = setup();
    wp.addPost({ id: 1, slug: "live" });
    const live = await failure(c.write!("redirect", redirectTarget("/live"), "https://shop.example/x/"));
    expect(live.transient).toBe(false);
    expect(live.authFailed).toBe(false);
    expect(live.message).toBe("That address is a live page on this site, so HUI won't redirect it.");

    const loop = await failure(c.write!("redirect", redirectTarget("/same"), "https://shop.example/same/"));
    expect(loop.message).toBe("A redirect can't point to its own address.");

    wp.state.redirects.set("/a", "https://shop.example/b/");
    const chain = await failure(c.write!("redirect", redirectTarget("/b"), "https://shop.example/c/"));
    expect(chain.transient).toBe(false);
    expect(chain.message).toBe("This would chain two redirects. Point the redirect at the final page instead.");
    expect(wp.state.redirects.has("/b")).toBe(false);
  });

  it("refuses a destination on another host without sending it", async () => {
    const { c, wp } = setup();
    for (const to of ["https://evil.example/x", "javascript:alert(1)", "/relative", "https://shop.example/a b"]) {
      await failure(c.write!("redirect", redirectTarget("/old"), to));
    }
    expect(wp.writes()).toHaveLength(0);
  });

  it("puts the old destination back when WordPress stores something else", async () => {
    const { c, wp } = setup();
    wp.state.redirects.set("/old", "https://shop.example/a/");
    wp.setIntercept((call) =>
      call.method === "POST" && call.body?.to === "https://shop.example/b/"
        ? (wp.state.redirects.set("/old", "https://shop.example/b/?mangled"),
          wp.json(200, { from: "/old", to: "https://shop.example/b/?mangled", created: "" }))
        : undefined,
    );
    const err = await failure(c.write!("redirect", redirectTarget("/old"), "https://shop.example/b/"));
    expect(err.message).toContain("put the old value back");
    expect(wp.state.redirects.get("/old")).toBe("https://shop.example/a/");
  });

  it("an Editor's 403 on the endpoint is a refusal, not a broken login", async () => {
    const { c, wp } = setup();
    wp.state.caps.edit_others_posts = false;
    const read = await c.read("redirect", redirectTarget("/old"));
    expect(read).toMatchObject({ ok: false, transient: false });
    const err = await failure(c.write!("redirect", redirectTarget("/old"), "https://shop.example/x/"));
    expect(err.authFailed).toBe(false);
  });
});

describe("robots.txt", () => {
  const RULES = "User-agent: *\nDisallow: /cart/\n\nSitemap: https://shop.example/sitemap_index.xml";

  it("reads null while WordPress's default is served, writes, and undoes back to the default", async () => {
    const { c, wp } = setup();
    expect(await c.read("robots_txt", site())).toEqual({ ok: true, value: null });

    expect(await c.write!("robots_txt", site(), RULES)).toEqual({ note: null });
    expect(wp.state.robots.text).toBe(RULES);
    expect(await c.read("robots_txt", site())).toEqual({ ok: true, value: RULES });

    await c.write!("robots_txt", site(), null);
    expect(wp.state.robots.text).toBeNull();
    expect(wp.writes().at(-1)!.body).toEqual({ text: "" });
  });

  it("refuses text its sanitizer would change, without sending it", async () => {
    const { c, wp } = setup();
    for (const bad of ["User-agent: *\nNoindex: /x", "<b>User-agent: *</b>", "just words"]) {
      await failure(c.write!("robots_txt", site(), bad));
    }
    expect(wp.writes()).toHaveLength(0);
  });

  it("saves but says so when 'Discourage search engines' keeps it from being served", async () => {
    const { c, wp } = setup();
    wp.state.robots.discouraged = true;
    const res = await c.write!("robots_txt", site(), RULES);
    expect(wp.state.robots.text).toBe(RULES);
    expect(res).toEqual({
      note: "Saved, but WordPress isn't serving it: \"Discourage search engines from indexing this site\" is on (Settings > Reading). It goes live when that is turned off.",
    });
  });

  it("fails clearly when a real robots.txt appeared since connecting", async () => {
    const { c, wp } = setup();
    wp.state.robots.physical = true;
    const read = await c.read("robots_txt", site());
    expect(read).toEqual({
      ok: false,
      reason: "This site has a real robots.txt file, so HUI can't change it. Edit that file instead.",
      transient: false,
    });
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(err.message).toBe("This site has a real robots.txt file, so HUI can't change it. Edit that file instead.");
    expect(wp.writes()).toHaveLength(0);
  });

  it("can still remove HUI's text (undo) after a real robots.txt appeared", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = RULES;
    wp.state.robots.physical = true;
    await c.write!("robots_txt", site(), null);
    expect(wp.state.robots.text).toBeNull();
  });

  it("puts the old text back when WordPress stores something else", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = "User-agent: *\nAllow: /";
    wp.setMangle((field, v) => (field === "robots" && v !== "User-agent: *\nAllow: /" ? `${v}\nDisallow: /x` : v));
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(err.message).toContain("put the old value back");
    expect(wp.state.robots.text).toBe("User-agent: *\nAllow: /");
  });

  it("exposes what is served now and its Sitemap lines, for proposals", async () => {
    const { c, wp } = setup();
    expect(await c.robotsTxt!()).toEqual({
      stored: null,
      served: DEFAULT_ROBOTS(wp.origin),
      physical: false,
      discouraged: false,
      sitemaps: ["Sitemap: https://shop.example/sitemap_index.xml"],
    });
    const publicCall = wp.calls.find((call) => call.path === "/robots.txt")!;
    expect(publicCall.authorization).toBeNull();
  });

  it("sitemapLines keeps every Sitemap line, normalized", () => {
    expect(sitemapLines("User-agent: *\nsitemap:https://a.example/s.xml\n  Sitemap: https://a.example/b.xml  \n# Sitemap: x")).toEqual([
      "Sitemap: https://a.example/s.xml",
      "Sitemap: https://a.example/b.xml",
    ]);
  });
});

describe("llms.txt", () => {
  const TEXT = "# Shop\n\n> Coffee gear.\n\n- [Guides](https://shop.example/guides/)";

  it("writes, then checks /llms.txt on the site serves it, and undoes", async () => {
    const { c, wp } = setup();
    expect(await c.read("llms_txt", site())).toEqual({ ok: true, value: null });
    await c.write!("llms_txt", site(), TEXT);
    expect(wp.state.llms.text).toBe(TEXT);
    const check = wp.calls.find((call) => call.path === "/llms.txt")!;
    expect(check.url).toMatch(/^https:\/\/shop\.example\/llms\.txt\?hui_check=\d+$/);
    expect(check.authorization).toBeNull();
    expect(await c.read("llms_txt", site())).toEqual({ ok: true, value: TEXT });

    await c.write!("llms_txt", site(), null);
    expect(wp.state.llms.text).toBeNull();
  });

  it("undoes the write and says why when the web server doesn't pass /llms.txt to WordPress", async () => {
    const { c, wp } = setup();
    wp.state.llms.reachable = false;
    const err = await failure(c.write!("llms_txt", site(), TEXT));
    expect(err.transient).toBe(false);
    expect(err.message).toBe(
      "Your web server doesn't pass /llms.txt to WordPress, so nobody can see it. HUI removed what it saved. Ask your host to send requests for missing files to WordPress.",
    );
    expect(wp.state.llms.text).toBeNull();
  });

  it("treats a redirect on /llms.txt as not reachable, without following it", async () => {
    const { c, wp } = setup();
    wp.setIntercept((call) =>
      call.path === "/llms.txt" ? new Response(null, { status: 301, headers: { location: "https://evil.example/" } }) : undefined,
    );
    await failure(c.write!("llms_txt", site(), TEXT));
    expect(wp.calls.some((call) => call.url.startsWith("https://evil.example"))).toBe(false);
    expect(wp.state.llms.text).toBeNull();
  });

  it("restores the earlier text when the served file doesn't match", async () => {
    const { c, wp } = setup();
    wp.state.llms.text = "# Old";
    wp.setIntercept((call) => (call.path === "/llms.txt" ? new Response("# Cached copy\n", { status: 200 }) : undefined));
    const err = await failure(c.write!("llms_txt", site(), TEXT));
    expect(err.message).toContain("/llms.txt");
    expect(wp.state.llms.text).toBe("# Old");
  });

  it("validates with the llms.txt sanitizer before sending", async () => {
    const { c, wp } = setup();
    await failure(c.write!("llms_txt", site(), "# Hi\n<script>alert(1)</script>"));
    expect(wp.writes()).toHaveLength(0);
  });
});

describe("site tagline", () => {
  it("reads, writes and undoes the WordPress tagline (entities decoded)", async () => {
    const { c, wp } = setup();
    expect(await c.read("site_tagline", site())).toEqual({ ok: true, value: "Just another WordPress site" });
    await c.write!("site_tagline", site(), "Coffee gear & guides for home baristas");
    expect(wp.state.tagline).toBe("Coffee gear &amp; guides for home baristas");
    expect(await c.read("site_tagline", site())).toEqual({ ok: true, value: "Coffee gear & guides for home baristas" });
    await c.write!("site_tagline", site(), "Just another WordPress site");
    expect(wp.state.tagline).toBe("Just another WordPress site");
    await c.write!("site_tagline", site(), null);
    expect(await c.read("site_tagline", site())).toEqual({ ok: true, value: null });
  });

  it("refuses markup and puts the old tagline back when WordPress changes it", async () => {
    const { c, wp } = setup();
    await failure(c.write!("site_tagline", site(), "Hi <b>there</b>"));
    expect(wp.writes()).toHaveLength(0);
    wp.setMangle((field, v) => (field === "description" && v === "New" ? "Newer" : v));
    const err = await failure(c.write!("site_tagline", site(), "New"));
    expect(err.message).toContain("put the old value back");
    expect(wp.state.tagline).toBe("Just another WordPress site");
  });
});

describe("title templates", () => {
  it("reads, writes and undoes one template (Yoast)", async () => {
    const { c, wp } = setup();
    expect(await c.read("seo_template", template("post"))).toEqual({ ok: true, value: "%%title%% %%sep%% %%sitename%%" });
    expect(await c.read("seo_template", template("page"))).toEqual({ ok: true, value: null });
    await c.write!("seo_template", template("page"), "%%title%% | Shop");
    expect(wp.writes().at(-1)!.body).toEqual({ page: "%%title%% | Shop" });
    expect(wp.state.templates).toEqual({ post: "%%title%% %%sep%% %%sitename%%", page: "%%title%% | Shop" });
    await c.write!("seo_template", template("page"), null);
    expect(wp.writes().at(-1)!.body).toEqual({ page: null });
    expect(wp.state.templates.page).toBeNull();
  });

  it("works with Rank Math", async () => {
    const { c, wp } = setup({ plugin: { version: "1.1.0", seo: "rankmath" } });
    await c.write!("seo_template", template("post"), "%title% %sep% %sitename%");
    expect(wp.state.templates.post).toBe("%title% %sep% %sitename%");
  });

  it("on a 500 hui_write_failed reports what is stored now (the option was already written)", async () => {
    const { c, wp } = setup();
    // The SEO plugin rewrites every save, including HUI's attempt to put the old value back.
    wp.setMangle((field, v) => (field === "template_post" ? `${v} (edited)` : v));
    const err = await failure(c.write!("seo_template", template("post"), "%%title%% | Shop"));
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBe(wp.state.templates.post);
    expect(err.message).toContain(`"${wp.state.templates.post}"`);
  });

  it("on a 500 puts the old template back when it can, and says so", async () => {
    const { c, wp } = setup();
    wp.setMangle((field, v) => (field === "template_post" && v === "%%title%% | Shop" ? "%%title%%" : v));
    const err = await failure(c.write!("seo_template", template("post"), "%%title%% | Shop"));
    expect(err.message).toContain("put the old value back");
    expect(err.liveValue).toBe("%%title%% %%sep%% %%sitename%%");
    expect(wp.state.templates.post).toBe("%%title%% %%sep%% %%sitename%%");
  });

  it("refuses a template its sanitizer would change, without sending it", async () => {
    const { c, wp } = setup();
    await failure(c.write!("seo_template", template("post"), "%%title%%\n<b>x</b>"));
    expect(wp.writes()).toHaveLength(0);
  });
});

describe("plugin 1.0.0 and Editors", () => {
  it("plugin 1.0.0: site-level reads and writes are refused with no request", async () => {
    const { c, wp } = setup({ plugin: { version: "1.0.0", seo: "yoast" } });
    expect(await c.read("robots_txt", site())).toMatchObject({ ok: false, transient: false });
    await failure(c.write!("robots_txt", site(), "User-agent: *\nAllow: /"));
    await failure(c.write!("redirect", redirectTarget("/old"), "https://shop.example/x/"));
    expect(wp.calls).toHaveLength(0);
  });

  it("Editor: site-wide reads and writes are refused with no request", async () => {
    const { c, wp } = setup({ caps: { manage_options: false } });
    for (const type of SITE_WIDE_ADMIN) {
      expect(await c.read(type, type === "seo_template" ? template("post") : site())).toMatchObject({ ok: false });
    }
    await failure(c.write!("site_tagline", site(), "x"));
    expect(wp.calls).toHaveLength(0);
  });
});

describe("writes WordPress didn't confirm (review round 1)", () => {
  const RULES = "User-agent: *\nDisallow: /cart/";
  const OLD = "User-agent: *\nAllow: /";
  const fail500 = (wp: ReturnType<typeof fakeWordPress>) =>
    wp.wpError(500, "hui_write_failed", "The text could not be saved.");

  /** Applies the first matching write to the fake's state, then answers it with `answer`. */
  function afterWrite(
    wp: ReturnType<typeof fakeWordPress>,
    match: (call: { method: string; path: string }) => boolean,
    apply: (body: Record<string, unknown>, url: URL) => void,
    answer: () => Response,
    times = 1,
  ) {
    let left = times;
    wp.setIntercept((call) => {
      if (left === 0 || !match(call)) return undefined;
      left--;
      apply(call.body ?? {}, new URL(call.url));
      return answer();
    });
  }

  it("robots: 500 after the option was written -> old text back, transient", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = OLD;
    afterWrite(wp, (x) => x.method === "POST" && x.path.endsWith("/hui/v1/robots"), (b) => (wp.state.robots.text = String(b.text)), () => fail500(wp));
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(wp.state.robots.text).toBe(OLD);
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBe(OLD);
    expect(err.message).toContain("didn't confirm");
  });

  it("robots: 500 and the restore fails too -> non-transient, liveValue is what is live", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = OLD;
    afterWrite(wp, (x) => x.method === "POST" && x.path.endsWith("/hui/v1/robots"), (b) => {
      if (b.text === RULES) wp.state.robots.text = RULES;
    }, () => fail500(wp), 2);
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(wp.state.robots.text).toBe(RULES);
    expect(err.transient).toBe(false);
    expect(err.liveValue).toBe(RULES);
    expect(err.message).toContain("could not put the old value back");
  });

  it("robots: timeout after the write -> old text back, transient", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = OLD;
    let done = false;
    wp.setIntercept((call) => {
      if (done || call.method !== "POST" || !call.path.endsWith("/hui/v1/robots")) return undefined;
      done = true;
      wp.state.robots.text = String(call.body!.text);
      throw new DOMException("timed out", "TimeoutError");
    });
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(wp.state.robots.text).toBe(OLD);
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBe(OLD);
  });

  it("llms: 500 after the write -> removed again", async () => {
    const { c, wp } = setup();
    afterWrite(wp, (x) => x.method === "POST" && x.path.endsWith("/hui/v1/llms"), (b) => (wp.state.llms.text = String(b.text)), () => fail500(wp));
    const err = await failure(c.write!("llms_txt", site(), "# Shop"));
    expect(wp.state.llms.text).toBeNull();
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBeNull();
  });

  it("redirect create: 500 after saving -> deleted again", async () => {
    const { c, wp } = setup();
    afterWrite(wp, (x) => x.method === "POST" && x.path.endsWith("/hui/v1/redirects"), (b) => wp.state.redirects.set(String(b.from), String(b.to)), () => fail500(wp));
    const err = await failure(c.write!("redirect", redirectTarget("/old"), "https://shop.example/new/"));
    expect(wp.state.redirects.has("/old")).toBe(false);
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBeNull();
  });

  it("redirect delete: 500 after deleting -> put back", async () => {
    const { c, wp } = setup();
    wp.state.redirects.set("/old", "https://shop.example/a/");
    afterWrite(wp, (x) => x.method === "DELETE", (_b, url) => wp.state.redirects.delete(String(url.searchParams.get("from"))), () => fail500(wp));
    const err = await failure(c.write!("redirect", redirectTarget("/old"), null));
    expect(wp.state.redirects.get("/old")).toBe("https://shop.example/a/");
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBe("https://shop.example/a/");
  });

  it("tagline: 500 after saving -> old tagline back", async () => {
    const { c, wp } = setup();
    afterWrite(wp, (x) => x.method === "POST" && x.path.endsWith("/wp/v2/settings"), (b) => (wp.state.tagline = String(b.description)), () => wp.wpError(500, "internal_error", "boom"));
    const err = await failure(c.write!("site_tagline", site(), "Coffee gear"));
    expect(wp.state.tagline).toBe("Just another WordPress site");
    expect(err.transient).toBe(true);
    expect(err.liveValue).toBe("Just another WordPress site");
  });

  it("a mismatch whose restore fails carries the live value", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = OLD;
    wp.setMangle((field, v) => (field === "robots" ? `${v}\nDisallow: /x` : v));
    const err = await failure(c.write!("robots_txt", site(), RULES));
    expect(err.message).toContain("could not put the old value back");
    expect(err.liveValue).toBe(wp.state.robots.text);
    expect(err.transient).toBe(false);
  });
});

describe("llms.txt check failures (review round 1)", () => {
  const TEXT = "# Shop";
  const answerCheck = (wp: ReturnType<typeof fakeWordPress>, res: () => Response) =>
    wp.setIntercept((call) => (call.path === "/llms.txt" ? res() : undefined));

  for (const status of [503, 429]) {
    it(`${status} from /llms.txt is a transient "couldn't check", with the old text back`, async () => {
      const { c, wp } = setup();
      answerCheck(wp, () => new Response("busy", { status }));
      const err = await failure(c.write!("llms_txt", site(), TEXT));
      expect(err.transient).toBe(true);
      expect(err.message).toBe("HUI couldn't check /llms.txt on your site just now, so it put the old llms.txt back. Try again later.");
      expect(wp.state.llms.text).toBeNull();
    });
  }

  it("403 from /llms.txt mentions a firewall and is not transient", async () => {
    const { c, wp } = setup();
    answerCheck(wp, () => new Response("<html>Blocked</html>", { status: 403 }));
    const err = await failure(c.write!("llms_txt", site(), TEXT));
    expect(err.transient).toBe(false);
    expect(err.message).toContain("firewall or security plugin");
    expect(wp.state.llms.text).toBeNull();
  });
});

describe("robotsTxt sitemaps (review round 1)", () => {
  it("unions Sitemap lines from what is served and what is stored", async () => {
    const { c, wp } = setup();
    wp.state.robots.text = "User-agent: *\nAllow: /\nSitemap: https://shop.example/a.xml";
    wp.setIntercept((call) =>
      call.path === "/robots.txt" ? new Response("User-agent: *\nSitemap: https://shop.example/b.xml\n", { status: 200 }) : undefined,
    );
    expect((await c.robotsTxt!()).sitemaps).toEqual(["Sitemap: https://shop.example/b.xml", "Sitemap: https://shop.example/a.xml"]);
    wp.setIntercept((call) => (call.path === "/robots.txt" ? new Response("User-agent: *\nAllow: /\n", { status: 200 }) : undefined));
    expect((await c.robotsTxt!()).sitemaps).toEqual(["Sitemap: https://shop.example/a.xml"]);
  });
});
