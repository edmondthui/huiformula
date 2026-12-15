import type { FetchLike } from "@/lib/crawl/safe-fetch";

/** An in-memory WordPress (core REST + the HUI Connector plugin) behind a `FetchLike`. */

export interface FakePost {
  id: number;
  type: "post" | "page";
  title?: string;
  /** WordPress's `date_gmt`: UTC, no zone suffix. */
  dateGmt?: string;
  slug: string;
  status: string;
  content: string;
  excerpt: string;
  categories: number[];
  tags: number[];
  /** Path with `%slug%`, e.g. `/%slug%/` or `/guides/%slug%/`. */
  permalink: string;
}

export interface FakeMeta {
  seo_title: string | null;
  meta_description: string | null;
  canonical: string | null;
  noindex: boolean | null;
  jsonld: string | null;
}

export interface FakeCall {
  method: string;
  url: string;
  path: string;
  body: Record<string, unknown> | null;
  authorization: string | null;
}

export interface FakeWpOptions {
  origin?: string;
  user?: string;
  password?: string;
  /** null = plugin not installed. */
  plugin?: { version: string; seo: string } | null;
  caps?: Record<string, boolean>;
  /** false = Application Passwords turned off (the REST index has no authorization endpoint). */
  appPasswords?: boolean;
}

/** What WordPress + an SEO plugin serve at /robots.txt when HUI has stored nothing. */
export const DEFAULT_ROBOTS = (origin: string) =>
  `User-agent: *\nDisallow: /wp-admin/\nAllow: /wp-admin/admin-ajax.php\n\nSitemap: ${origin}/sitemap_index.xml\n`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const wpError = (status: number, code: string, message: string, data: Record<string, unknown> = {}) =>
  json(status, { code, message, data: { status, ...data } });

const emptyMeta = (): FakeMeta => ({
  seo_title: null,
  meta_description: null,
  canonical: null,
  noindex: null,
  jsonld: null,
});

const normPath = (p: string) => {
  const d = decodeURIComponent(p).replace(/\/+$/, "");
  return d === "" ? "/" : d;
};

/** The uuid WordPress reports for the Application Password HUI logs in with. */
export const APP_PASSWORD_UUID = "6a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

export function fakeWordPress(opts: FakeWpOptions = {}) {
  const origin = opts.origin ?? "https://shop.example";
  const user = opts.user ?? "hui";
  const password = opts.password ?? "abcd EFGH 1234 ijkl MNOP 5678";
  const state = {
    /** True once the Application Password HUI was first given (`APP_PASSWORD_UUID`) was deleted. */
    appPasswordRevoked: false,
    /** Live Application Passwords by uuid (the one HUI is given first, plus any it created). */
    appPasswords: new Map<string, { password: string; name: string; app_id: string }>([[APP_PASSWORD_UUID, { password, name: "HUI", app_id: "" }]]),
    /** False: creating an Application Password fails (e.g. a security plugin blocks it). */
    allowCreate: true,
    nextAppPassword: 1,
    plugin: opts.plugin === undefined ? { version: "1.1.0", seo: "yoast" } : opts.plugin,
    caps: {
      edit_posts: true,
      edit_pages: true,
      edit_others_posts: true,
      manage_options: true,
      ...opts.caps,
    } as Record<string, boolean>,
    posts: new Map<number, FakePost>(),
    meta: new Map<number, FakeMeta>(),
    categories: new Map<number, string>([[1, "Uncategorized"]]),
    tags: new Map<number, string>(),
    redirects: new Map<string, string>(),
    pageOnFront: 0,
    /** Stored raw, as WordPress does after `esc_html`. */
    tagline: "Just another WordPress site",
    robots: { text: null as string | null, physical: false, discouraged: false },
    llms: { text: null as string | null, physical: false, /** false: the web server never passes /llms.txt to WordPress. */ reachable: true },
    /** Title templates per SEO plugin option (only yoast and rankmath have any). */
    templates: { post: "%%title%% %%sep%% %%sitename%%" as string | null, page: null as string | null },
    nextTermId: 100,
    nextPostId: 500,
  };
  const calls: FakeCall[] = [];
  /** Return a Response to answer a request yourself (fault injection), or undefined to pass. */
  let intercept: ((call: FakeCall) => Response | undefined | void) | null = null;
  /** Changes what the plugin stores for a text field (simulates a sanitizer). */
  let mangle: ((field: string, value: string) => string) | null = null;

  const linkOf = (p: FakePost) =>
    p.id === state.pageOnFront ? `${origin}/` : `${origin}${p.permalink.replace("%slug%", p.slug)}`;

  const addPost = (p: Partial<FakePost> & { id: number; slug: string }): FakePost => {
    const post: FakePost = {
      type: "post",
      status: "publish",
      content: "",
      excerpt: "",
      categories: p.type === "page" ? [] : [1],
      tags: [],
      permalink: "/%slug%/",
      ...p,
    };
    state.posts.set(post.id, post);
    return post;
  };

  const shape = (p: FakePost, fields: string | null) => {
    const full: Record<string, unknown> = {
      id: p.id,
      type: p.type,
      slug: p.slug,
      status: p.status,
      link: linkOf(p),
      title: { raw: p.title ?? "", rendered: p.title ?? "" },
      date_gmt: p.dateGmt ?? "2026-01-01T00:00:00",
      content: { raw: p.content, rendered: p.content },
      excerpt: { raw: p.excerpt, rendered: p.excerpt },
      ...(p.type === "post" ? { categories: p.categories, tags: p.tags } : {}),
    };
    if (!fields) return full;
    return Object.fromEntries(fields.split(",").filter((f) => f in full).map((f) => [f, full[f]]));
  };

  const termList = (map: Map<number, string>, q: URLSearchParams) => {
    let items = [...map.entries()].map(([id, name]) => ({ id, name: name.replace(/&/g, "&amp;") }));
    const include = q.get("include");
    if (include !== null) {
      const ids = include.split(",").map(Number);
      items = items.filter((t) => ids.includes(t.id));
    }
    const search = q.get("search");
    if (search !== null) items = items.filter((t) => map.get(t.id)!.toLowerCase().includes(search.toLowerCase()));
    return json(200, items);
  };

  function fileState(robots: boolean) {
    if (robots) {
      const { text, physical, discouraged } = state.robots;
      return { text, physical, discouraged, serving: text !== null && !physical && !discouraged };
    }
    const { text, physical } = state.llms;
    return { text, physical, serving: text !== null && !physical };
  }

  function publicFile(path: string): Response {
    const text = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    const notFound = () => new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } });
    if (path === "/robots.txt") {
      if (state.robots.physical) return text("User-agent: *\nDisallow: /private/\n");
      if (state.robots.discouraged) return text("User-agent: *\nDisallow: /\n");
      return text(state.robots.text !== null ? `${state.robots.text}\n` : DEFAULT_ROBOTS(origin));
    }
    if (state.llms.physical) return text("# Real file\n");
    if (!state.llms.reachable || state.llms.text === null) return notFound();
    return text(`${state.llms.text}\n`);
  }

  function route(call: FakeCall, url: URL): Response {
    const q = url.searchParams;
    const path = call.path;
    if (call.method === "GET" && (path === "/robots.txt" || path === "/llms.txt")) return publicFile(path);
    if (call.method === "GET" && path === "/wp-json/") {
      // The public REST index (no login needed), as WordPress core serves it.
      return json(200, {
        name: "Shop",
        namespaces: ["wp/v2", "hui/v1"],
        authentication:
          opts.appPasswords === false
            ? []
            : { "application-passwords": { endpoints: { authorization: `${origin}/wp-admin/authorize-application.php` } } },
      });
    }
    const usedUuid = [...state.appPasswords.entries()].find(
      ([, p]) => call.authorization === `Basic ${Buffer.from(`${user}:${p.password}`).toString("base64")}`,
    )?.[0];
    if (!usedUuid) {
      return wpError(401, "rest_not_logged_in", "You are not currently logged in.");
    }
    if (!path.startsWith("/wp-json/")) return new Response("<html>not rest</html>", { status: 404 });
    const r = path.slice("/wp-json".length);
    const body = call.body ?? {};

    if (r === "/wp/v2/users/me") return json(200, { id: 7, name: user, capabilities: state.caps });
    if (r === "/wp/v2/users/me/application-passwords/introspect" && call.method === "GET") {
      const p = state.appPasswords.get(usedUuid)!;
      return json(200, { uuid: usedUuid, app_id: p.app_id, name: p.name });
    }
    if (r === "/wp/v2/users/me/application-passwords" && call.method === "POST") {
      if (!state.allowCreate) return wpError(403, "rest_cannot_create_application_passwords", "Sorry, you are not allowed to create application passwords.");
      const n = state.nextAppPassword++;
      const uuid = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const created = { password: `newPassword${n}abcdefghijklm`.slice(0, 24), name: String(body.name ?? ""), app_id: String(body.app_id ?? "") };
      state.appPasswords.set(uuid, created);
      return json(201, { uuid, app_id: created.app_id, name: created.name, created: "2026-12-14T00:00:00", last_used: null, last_ip: null, password: created.password });
    }
    const del = /^\/wp\/v2\/users\/me\/application-passwords\/([0-9a-f-]{36})$/.exec(r);
    if (del && call.method === "DELETE") {
      const p = state.appPasswords.get(del[1]);
      if (!p) return wpError(404, "rest_application_password_not_found", "Application password not found.");
      state.appPasswords.delete(del[1]);
      if (del[1] === APP_PASSWORD_UUID) state.appPasswordRevoked = true;
      return json(200, { deleted: true, previous: { uuid: del[1], name: p.name } });
    }

    if (r === "/wp/v2/settings") {
      if (!state.caps.manage_options) return wpError(403, "rest_forbidden", "Sorry, you are not allowed to do that.");
      if (call.method === "POST" && typeof body.description === "string") {
        // sanitize_option('blogdescription'): kses, then esc_html.
        const v = mangle ? mangle("description", body.description) : body.description;
        state.tagline = v.replace(/<[^>]*>/g, "").replace(/&/g, "&amp;").replace(/'/g, "&#039;").replace(/"/g, "&quot;");
      }
      return json(200, {
        title: "Shop",
        description: state.tagline,
        show_on_front: state.pageOnFront ? "page" : "posts",
        page_on_front: state.pageOnFront,
        default_category: 1,
      });
    }

    const list = /^\/wp\/v2\/(posts|pages)$/.exec(r);
    if (list && call.method === "GET") {
      const type = list[1] === "posts" ? "post" : "page";
      // `status=any` is every status but trash (and auto-drafts); the default is published only.
      const wanted = q.get("status") ?? "publish";
      let items = [...state.posts.values()].filter((p) => p.type === type && (wanted === "any" ? p.status !== "trash" : p.status === wanted));
      const slug = q.get("slug");
      if (slug !== null) items = items.filter((p) => p.slug === slug);
      return json(200, items.slice(0, Number(q.get("per_page") ?? 10)).map((p) => shape(p, q.get("_fields"))));
    }

    if (r === "/wp/v2/posts" && call.method === "POST") {
      if (!state.caps.edit_posts) return wpError(403, "rest_cannot_create", "Sorry, you are not allowed to create posts as this user.");
      const wanted = typeof body.slug === "string" ? body.slug : "post";
      const taken = [...state.posts.values()].some((o) => o.type === "post" && o.slug === wanted);
      const post = addPost({
        id: state.nextPostId++,
        slug: taken ? `${wanted}-2` : wanted,
        title: typeof body.title === "string" ? body.title : "",
        dateGmt: new Date().toISOString().slice(0, 19),
        status: typeof body.status === "string" ? body.status : "draft",
        content: typeof body.content === "string" ? body.content : "",
        excerpt: typeof body.excerpt === "string" ? body.excerpt : "",
        ...(Array.isArray(body.categories) && body.categories.length ? { categories: body.categories as number[] } : {}),
      });
      return json(201, shape(post, q.get("_fields")));
    }

    const single = /^\/wp\/v2\/(posts|pages)\/(\d+)$/.exec(r);
    if (single) {
      const type = single[1] === "posts" ? "post" : "page";
      const post = state.posts.get(Number(single[2]));
      if (!post || post.type !== type) return wpError(404, "rest_post_invalid_id", "Invalid post ID.");
      if (call.method === "DELETE") {
        // Without `force`, WordPress moves the post to the trash; a second time it answers 410.
        if (post.status === "trash") return wpError(410, "rest_already_trashed", "The post has already been deleted.");
        post.status = "trash";
        return json(200, shape(post, q.get("_fields")));
      }
      if (call.method === "POST") {
        if (typeof body.content === "string") post.content = body.content;
        if (typeof body.excerpt === "string") post.excerpt = body.excerpt;
        if (typeof body.slug === "string") {
          const taken = [...state.posts.values()].some((o) => o !== post && o.type === post.type && o.slug === body.slug);
          post.slug = taken ? `${body.slug}-2` : body.slug;
        }
        if (Array.isArray(body.categories)) {
          post.categories = (body.categories as number[]).length ? (body.categories as number[]) : [1];
        }
        if (Array.isArray(body.tags)) post.tags = body.tags as number[];
      }
      return json(200, shape(post, q.get("_fields")));
    }

    if (r === "/wp/v2/categories" && call.method === "GET") return termList(state.categories, q);
    if (r === "/wp/v2/tags" && call.method === "GET") return termList(state.tags, q);
    if (r === "/wp/v2/tags" && call.method === "POST") {
      const name = String(body.name ?? "");
      const existing = [...state.tags.entries()].find(([, n]) => n.toLowerCase() === name.toLowerCase());
      if (existing) return wpError(400, "term_exists", "A term with the name provided already exists.", { term_id: existing[0] });
      const id = state.nextTermId++;
      state.tags.set(id, name);
      return json(201, { id, name });
    }

    if (!r.startsWith("/hui/v1/") || !state.plugin) {
      return wpError(404, "rest_no_route", "No route was found matching the URL and request method.");
    }

    if (r === "/hui/v1/status") {
      return json(200, {
        plugin: "hui-connector",
        version: state.plugin.version,
        wp: "6.8",
        seo: state.plugin.seo,
        canManageOptions: state.caps.manage_options,
        physicalRobotsTxt: state.robots.physical,
        physicalLlmsTxt: state.llms.physical,
      });
    }

    const meta = /^\/hui\/v1\/meta\/(\d+)$/.exec(r);
    if (meta) {
      const id = Number(meta[1]);
      if (!state.posts.has(id)) return wpError(404, "hui_not_found", "No post or page with that ID.");
      const m = state.meta.get(id) ?? emptyMeta();
      state.meta.set(id, m);
      if (call.method === "POST") {
        if (("canonical" in body || "noindex" in body) && !state.caps.edit_others_posts) {
          return wpError(403, "hui_forbidden_advanced", "Changing canonical or noindex needs a user who can edit other people's posts (Editor or Administrator).");
        }
        for (const field of ["seo_title", "meta_description", "canonical", "jsonld"] as const) {
          if (!(field in body)) continue;
          const v = body[field];
          const text = typeof v === "string" ? (mangle ? mangle(field, v) : v) : "";
          m[field] = text === "" ? null : text;
        }
        if ("noindex" in body) m.noindex = body.noindex === null ? null : Boolean(body.noindex);
      }
      return json(200, { id, ...m });
    }

    const siteWide = ["/hui/v1/robots", "/hui/v1/llms", "/hui/v1/templates", "/hui/v1/redirects"];
    if (siteWide.includes(r) && /^1\.0\./.test(state.plugin.version)) {
      return wpError(404, "rest_no_route", "No route was found matching the URL and request method.");
    }

    if (r === "/hui/v1/robots" || r === "/hui/v1/llms") {
      if (!state.caps.manage_options) return wpError(403, "hui_forbidden", "Changing robots.txt or llms.txt needs an Administrator.");
      const file = r === "/hui/v1/robots" ? state.robots : state.llms;
      if (call.method === "POST") {
        if (!("text" in body)) return wpError(400, "hui_no_fields", "Send text (an empty string removes it).");
        const raw = body.text === null ? "" : String(body.text);
        const text = (mangle ? mangle(r.slice(8), raw) : raw).replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim();
        if (text !== "" && file.physical) {
          return wpError(409, "hui_physical_file", "A real file exists in the site root, so WordPress cannot serve this one.", { physical: true });
        }
        file.text = text === "" ? null : text;
      }
      return json(200, fileState(r === "/hui/v1/robots"));
    }

    if (r === "/hui/v1/templates") {
      if (!state.caps.manage_options) return wpError(403, "hui_forbidden", "Changing SEO title templates needs an Administrator.");
      const seo = state.plugin.seo;
      const supported = seo === "yoast" || seo === "rankmath";
      if (call.method === "POST") {
        if (!supported) {
          return wpError(409, "hui_templates_unsupported", "Title templates can only be changed with Yoast SEO or Rank Math.", { supported: false });
        }
        for (const which of ["post", "page"] as const) {
          if (!(which in body)) continue;
          const sent = body[which] === null ? "" : String(body[which]).trim();
          const stored = mangle ? mangle(`template_${which}`, sent) : sent;
          state.templates[which] = stored === "" ? null : stored;
          if (stored !== sent) {
            return wpError(500, "hui_write_failed", `The ${which} title template was not saved as sent.`, {
              stored: { post: state.templates.post, page: state.templates.page },
            });
          }
        }
      }
      return json(200, supported ? { supported, seo, post: state.templates.post, page: state.templates.page } : { supported, seo });
    }

    if (r === "/hui/v1/redirects") {
      if (!state.caps.edit_others_posts) {
        return wpError(403, "hui_forbidden", "Managing redirects needs a user who can edit other people's posts (Editor or Administrator).");
      }
      if (call.method === "GET") {
        return json(200, [...state.redirects.entries()].map(([from, to]) => ({ from, to, created: "2026-12-14T00:00:00Z" })));
      }
      if (call.method === "POST") {
        const from = normPath(String(body.from));
        const to = String(body.to);
        const live = [...state.posts.values()].some(
          (p) => p.status === "publish" && normPath(new URL(linkOf(p)).pathname) === from,
        );
        if (live) return wpError(409, "hui_redirect_live_page", "That path is a published page on this site. Only missing pages can be redirected.");
        const toPath = normPath(new URL(to).pathname);
        if (toPath === from) return wpError(409, "hui_redirect_loop", "A path cannot be redirected to itself.");
        for (const [otherFrom, otherTo] of state.redirects) {
          if (otherFrom === from) continue;
          if (otherFrom === toPath || normPath(new URL(otherTo).pathname) === from) {
            return wpError(409, "hui_redirect_chain", "Another redirect already points to this path. Change that redirect instead.");
          }
        }
        state.redirects.set(from, to);
        return json(200, { from, to, created: "2026-12-14T00:00:00Z" });
      }
      if (call.method === "DELETE") {
        const from = normPath(String(q.get("from")));
        return json(200, { from, deleted: state.redirects.delete(from) });
      }
    }
    return wpError(404, "rest_no_route", "No route was found matching the URL and request method.");
  }

  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const call: FakeCall = {
      method: init?.method ?? "GET",
      url: rawUrl,
      path: url.pathname,
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      authorization: init?.headers?.Authorization ?? null,
    };
    calls.push(call);
    if (url.origin !== origin) throw new Error(`fake WordPress got a request for another origin: ${url.origin}`);
    const injected = intercept?.(call);
    if (injected) return injected;
    return route(call, url);
  };

  return {
    origin,
    user,
    password,
    state,
    calls,
    fetch,
    addPost,
    linkOf,
    json,
    wpError,
    setIntercept: (fn: typeof intercept) => {
      intercept = fn;
    },
    setMangle: (fn: typeof mangle) => {
      mangle = fn;
    },
    writes: () => calls.filter((c) => c.method !== "GET"),
  };
}

export type FakeWordPress = ReturnType<typeof fakeWordPress>;
