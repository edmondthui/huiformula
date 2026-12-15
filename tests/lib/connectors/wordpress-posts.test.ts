import { describe, expect, it } from "vitest";
import { ConnectorError } from "@/lib/connectors/types";
import { capabilitiesFor, wordpressConnector, type WordPressConn } from "@/lib/connectors/wordpress";
import { FORBIDDEN_MESSAGE } from "@/lib/connectors/wp-client";
import { fakeWordPress } from "../../helpers/fake-wp";

function setup(opts: Parameters<typeof fakeWordPress>[0] = {}) {
  const wp = fakeWordPress(opts);
  const status = { pluginVersion: "1.1.0", seoPlugin: "yoast" as const, canManageOptions: true };
  const conn: WordPressConn = { wpUrl: wp.origin, wpUser: wp.user, password: wp.password, ...status, capabilities: capabilitiesFor(status) };
  const c = wordpressConnector(conn, wp.fetch);
  return { wp, c, createPost: c.createPost!, trashPost: c.trashPost! };
}

const POST = { title: "Wash a plush", html: "<p>Body</p>", slug: "wash-a-plush", excerpt: "How to wash a plush.", status: "draft" as const, categoryId: 4 };

async function failure(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected a ConnectorError");
}

describe("createPost", () => {
  it("createPost sends title, content, slug, excerpt, status and category", async () => {
    const { wp, createPost } = setup();
    wp.state.categories.set(4, "Care");
    const made = await createPost(POST);
    const call = wp.writes().at(-1)!;
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/wp-json/wp/v2/posts");
    expect(call.body).toEqual({ title: "Wash a plush", content: "<p>Body</p>", slug: "wash-a-plush", excerpt: "How to wash a plush.", status: "draft", categories: [4] });
    const stored = wp.state.posts.get(made.id)!;
    expect(stored).toMatchObject({ title: "Wash a plush", slug: "wash-a-plush", status: "draft", categories: [4] });
    expect(made.link).toBe(wp.linkOf(stored));
  });

  it("leaves the category to WordPress when none is chosen, and can publish right away", async () => {
    const { wp, createPost } = setup();
    const made = await createPost({ ...POST, categoryId: null, status: "publish" });
    expect(wp.writes().at(-1)!.body).not.toHaveProperty("categories");
    expect(wp.state.posts.get(made.id)).toMatchObject({ status: "publish", categories: [1] });
  });

  it("refuses a reply without an id and link", async () => {
    const { wp, createPost } = setup();
    wp.setIntercept((call) => (call.method === "POST" ? wp.json(201, { id: "x" }) : undefined));
    await failure(createPost(POST));
  });

  it("passes on WordPress's refusal", async () => {
    const { wp, createPost } = setup({ caps: { edit_posts: false } });
    const err = await failure(createPost(POST));
    expect(err.message).toBe(FORBIDDEN_MESSAGE);
    expect(err.transient).toBe(false);
    expect(wp.state.posts.size).toBe(0);
  });
});

describe("trashPost", () => {
  it("moves the post to WordPress's trash (never a forced delete)", async () => {
    const { wp, trashPost } = setup();
    wp.addPost({ id: 12, slug: "a" });
    expect(await trashPost(12)).toBe("trashed");
    const call = wp.writes().at(-1)!;
    expect(call.method).toBe("DELETE");
    expect(call.path).toBe("/wp-json/wp/v2/posts/12");
    expect(call.url).not.toContain("force");
    expect(wp.state.posts.get(12)!.status).toBe("trash");
  });

  it("trashPost maps 404 to gone", async () => {
    const { trashPost } = setup();
    expect(await trashPost(99)).toBe("gone");
  });

  it("maps an already trashed post (410) to gone", async () => {
    const { wp, trashPost } = setup();
    wp.addPost({ id: 12, slug: "a", status: "trash" });
    expect(await trashPost(12)).toBe("gone");
  });

  it("throws other failures, transient ones marked so", async () => {
    const { wp, trashPost } = setup();
    wp.addPost({ id: 12, slug: "a" });
    wp.setIntercept((call) => (call.method === "DELETE" ? wp.wpError(503, "down", "Down") : undefined));
    expect((await failure(trashPost(12))).transient).toBe(true);
    wp.setIntercept((call) => (call.method === "DELETE" ? wp.wpError(403, "rest_cannot_delete", "No") : undefined));
    expect((await failure(trashPost(12))).message).toBe(FORBIDDEN_MESSAGE);
    expect(wp.state.posts.get(12)!.status).toBe("publish");
  });

  it("refuses an id that isn't a positive integer without sending anything", async () => {
    const { wp, trashPost } = setup();
    await failure(trashPost(0));
    expect(wp.calls).toHaveLength(0);
  });
});

describe("categoryOptions", () => {
  it("lists the site's categories with their ids and decoded names", async () => {
    const { wp, c } = setup();
    wp.state.categories.set(4, "Care & Cleaning");
    expect(await c.categoryOptions!()).toEqual([
      { id: 1, name: "Uncategorized" },
      { id: 4, name: "Care & Cleaning" },
    ]);
  });
});

describe("findPostBySlug", () => {
  it("finds posts of any status but trash, with their raw title and UTC date", async () => {
    const { wp, c } = setup();
    wp.addPost({ id: 12, slug: "wash-a-plush", status: "draft", title: "Wash & dry", dateGmt: "2026-12-15T10:00:00" });
    wp.addPost({ id: 13, slug: "wash-a-plush", status: "trash", title: "Old" });
    wp.addPost({ id: 14, slug: "other", status: "publish" });
    const found = await c.findPostBySlug!("wash-a-plush");
    expect(found).toEqual([{ id: 12, link: wp.linkOf(wp.state.posts.get(12)!), title: "Wash & dry", dateGmt: new Date("2026-12-15T10:00:00Z") }]);
    const url = new URL(wp.calls.at(-1)!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ slug: "wash-a-plush", status: "any", context: "edit", per_page: "10", _fields: "id,link,slug,title,date_gmt" });
  });
});

describe("postStatus", () => {
  it("reads a post's status; null when it no longer exists", async () => {
    const { wp, c } = setup();
    wp.addPost({ id: 12, slug: "a", status: "private" });
    expect(await c.postStatus!(12)).toBe("private");
    expect(new URL(wp.calls.at(-1)!.url).searchParams.get("_fields")).toBe("id,status");
    expect(await c.postStatus!(99)).toBeNull();
  });
});
