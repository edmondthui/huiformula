import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { connections, siteSettings, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeWordPress } from "../helpers/fake-wp";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string } | null,
  fetch: null as unknown,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
// The real connect, but against the fake WordPress (no network).
vi.mock("@/lib/connectors/connections", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/connectors/connections")>();
  return {
    ...orig,
    connectWordPress: (db: Db, siteId: string, input: Parameters<typeof orig.connectWordPress>[2]) =>
      orig.connectWordPress(db, siteId, input, state.fetch as FetchLike),
  };
});

import { connectWp, disconnectWp, saveAutoTypes } from "@/app/sites/[siteId]/settings/actions";

let db: Db;
let siteId: string;
let otherSiteId: string;
let wp: ReturnType<typeof fakeWordPress>;

const settings = (q: string) => `REDIRECT:/sites/${siteId}/settings?${q}`;
const form = (over: Record<string, string> = {}) => {
  const fd = new FormData();
  fd.set("wpUrl", wp.origin);
  fd.set("wpUser", wp.user);
  fd.set("appPassword", wp.password);
  for (const [k, v] of Object.entries(over)) fd.set(k, v);
  return fd;
};
const conn = async () => (await db.select().from(connections).where(eq(connections.siteId, siteId)))[0];
const autoTypes = async (id = siteId) =>
  (await db.select().from(siteSettings).where(eq(siteSettings.siteId, id)))[0]?.autoTypes ?? [];

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com" };
  wp = fakeWordPress();
  wp.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
  state.fetch = wp.fetch;
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://shop.example/", domain: "shop.example" },
      { accountId: "intruder", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherSiteId = o.id;
});

describe("owner and beta checks", () => {
  it("signed out: sign-in, back to settings", async () => {
    state.user = null;
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(
      `REDIRECT:/sign-in?next=${encodeURIComponent(`/sites/${siteId}/settings`)}`,
    );
    await expect(disconnectWp(siteId)).rejects.toThrow("REDIRECT:/sign-in");
    await expect(saveAutoTypes(siteId, [])).rejects.toThrow("REDIRECT:/sign-in");
  });

  it("another account's site (or a malformed id) is a 404 and nothing is touched", async () => {
    await expect(connectWp(otherSiteId, {}, form())).rejects.toThrow("NOT_FOUND");
    await expect(disconnectWp(otherSiteId)).rejects.toThrow("NOT_FOUND");
    await expect(saveAutoTypes(otherSiteId, ["seo_title"])).rejects.toThrow("NOT_FOUND");
    await expect(saveAutoTypes("not-a-uuid", ["seo_title"])).rejects.toThrow("NOT_FOUND");
    expect(wp.calls).toHaveLength(0);
    expect(await db.select().from(connections)).toHaveLength(0);
    expect(await db.select().from(siteSettings)).toHaveLength(0);
  });

  it("a non-beta owner goes back to the settings tab and nothing is touched", async () => {
    state.user = { id: "acct", email: "me@example.com" };
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    await expect(disconnectWp(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    await expect(saveAutoTypes(siteId, ["seo_title"])).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    expect(wp.calls).toHaveLength(0);
    expect(await db.select().from(connections)).toHaveLength(0);
    expect(await db.select().from(siteSettings)).toHaveLength(0);
  });
});

describe("connectWp", () => {
  it("connects, stores the password encrypted, and goes back to settings", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    const row = await conn();
    expect(row.status).toBe("active");
    expect(row.secretEnc).not.toContain(wp.password);
  });

  it("a refusal comes back as state, without the password", async () => {
    const res = await connectWp(siteId, {}, form({ appPassword: "wrong pass word 1234" }));
    // The address and username come back so the form isn't emptied; the password never does.
    expect(res).toEqual({ error: "WordPress didn't accept that username and application password.", wpUrl: wp.origin, wpUser: wp.user });
    expect(JSON.stringify(res)).not.toContain("wrong pass word 1234");
    expect(await conn()).toBeUndefined();
  });

  it("another host's address is refused before any request", async () => {
    const res = await connectWp(siteId, {}, form({ wpUrl: "https://evil.example" }));
    expect(res).toMatchObject({ error: "That address isn't this site. Use the WordPress address for shop.example.", wpUrl: "https://evil.example" });
    expect(wp.calls).toHaveLength(0);
  });

  it("refuses over-long fields and non-text values without calling WordPress", async () => {
    expect((await connectWp(siteId, {}, form({ wpUrl: `https://shop.example/${"a".repeat(300)}` }))).error).toBeTruthy();
    expect((await connectWp(siteId, {}, form({ wpUser: "u".repeat(201) }))).error).toBeTruthy();
    const long = "p".repeat(201);
    const res = await connectWp(siteId, {}, form({ appPassword: long }));
    expect(res.error).toBeTruthy();
    expect(res.error).not.toContain(long);
    const fd = form();
    fd.set("appPassword", new Blob(["x"]));
    expect((await connectWp(siteId, {}, fd)).error).toBeTruthy();
    expect(wp.calls).toHaveLength(0);
  });

  it("drops stored automatic types the new connection can't apply", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["seo_title", "excerpt"] });
    const noPlugin = fakeWordPress({ plugin: null });
    noPlugin.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
    state.fetch = noPlugin.fetch;
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    expect(await autoTypes()).toEqual(["excerpt"]);
  });
});

describe("disconnectWp", () => {
  it("destroys the password and turns every automatic fix off", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await saveAutoTypes(siteId, ["seo_title"]).catch(() => {});
    expect(await autoTypes()).toEqual(["seo_title"]);
    await expect(disconnectWp(siteId)).rejects.toThrow(settings("wp=disconnected"));
    const row = await conn();
    expect(row.status).toBe("disconnected");
    expect(row.secretEnc).toBe("");
    expect(await autoTypes()).toEqual([]);
  });
});

describe("saveAutoTypes", () => {
  it("keeps only types the connection supports and never the always-ask types", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(
      saveAutoTypes(siteId, ["meta_description", "seo_title", "noindex", "slug_change", "robots_txt", "seo_template", "bogus", "seo_title"]),
    ).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual(["seo_title", "meta_description"]);
    expect(await autoTypes(otherSiteId)).toEqual([]);
  });

  it("drops types this connection can't apply (an Editor can't change llms.txt)", async () => {
    const editor = fakeWordPress({ caps: { manage_options: false } });
    editor.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
    state.fetch = editor.fetch;
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(saveAutoTypes(siteId, ["llms_txt", "site_tagline", "excerpt"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual(["excerpt"]);
  });

  it("a manual site can't turn anything on", async () => {
    await expect(saveAutoTypes(siteId, ["seo_title", "excerpt"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual([]);
  });

  it("a broken connection can't turn anything on, but can turn things off", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(saveAutoTypes(siteId, ["seo_title"])).rejects.toThrow(settings("auto=saved"));
    await db.update(connections).set({ status: "error" }).where(eq(connections.siteId, siteId));
    await expect(saveAutoTypes(siteId, ["seo_title", "excerpt"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual([]);
  });

  it("refuses input that isn't a list of strings", async () => {
    await expect(saveAutoTypes(siteId, "seo_title" as unknown as string[])).rejects.toThrow(settings("auto=invalid"));
    await expect(saveAutoTypes(siteId, [42] as unknown as string[])).rejects.toThrow(settings("auto=invalid"));
    await expect(saveAutoTypes(siteId, Array(100).fill("seo_title"))).rejects.toThrow(settings("auto=invalid"));
  });
});
