import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import type { Db } from "@/lib/db/client";
import { aiCredentials, auditReports, connections, dailyReadouts, runs, shopifyInstallations, shopifyPlanRemainders, siteSettings, siteWritingProfiles, sites } from "@/lib/db/schema";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { getProfile, saveOwnerProfile } from "@/lib/articles/profile";
import { STORY_CAP, VOICE_CAP } from "@/lib/articles/types";
import { createTestDb } from "../helpers/db";
import { fakeWordPress } from "../helpers/fake-wp";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  fetch: null as unknown,
  shopFetch: null as unknown,
  storefrontFetch: null as unknown,
  cookies: new Map<string, { value: string; opts: Record<string, unknown> }>(),
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "huiformula.com" }),
  cookies: async () => ({
    set: (name: string, value: string, opts: Record<string, unknown>) => state.cookies.set(name, { value, opts }),
  }),
}));
vi.mock("@/lib/connectors/wp-authorize", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/connectors/wp-authorize")>();
  return { ...orig, findAuthorizeEndpoint: (wpUrl: string) => orig.findAuthorizeEndpoint(wpUrl, state.fetch as FetchLike) };
});
// Shopify requests go to the fake store, the storefront's to the fake storefront; nothing else is routed there.
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  const safeFetch: FetchLike = (url, init) => {
    const host = new URL(url).hostname;
    if (host.endsWith(".myshopify.com")) return (state.shopFetch as FetchLike)(url, init);
    if (host === "shop.example" && state.storefrontFetch) return (state.storefrontFetch as FetchLike)(url, init);
    return orig.safeFetch(url, init);
  };
  return { ...orig, safeFetch };
});
const enqueue = vi.hoisted(() => ({ buildVoice: vi.fn(async () => {}) }));
vi.mock("@/lib/articles/enqueue", () => ({ enqueueBuildVoice: enqueue.buildVoice }));
vi.mock("@/lib/free-audit/enqueue", () => ({ enqueueAuditRunFromWeb: async () => {}, getDailyTokenCap: () => 0 }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));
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
    settleWpUrl: (wpUrl: string) => orig.settleWpUrl(wpUrl, state.fetch as FetchLike),
  };
});

import {
  checkShopifyAction,
  connectWp,
  disconnectShopifyAction,
  disconnectWp,
  rebuildVoice,
  removeSite,
  saveAutoTypes,
  saveStorefrontPassword,
  saveVoiceStory,
  saveWritingSettings,
  startWpConnect,
} from "@/app/(app)/sites/[siteId]/settings/actions";
import { getConnectionSummary, SHOPIFY_FIRST_MESSAGE } from "@/lib/connectors/connections";
import { ConnectionCard } from "@/components/site/connection-card";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeStorefront, type FakeStorefront } from "../helpers/fake-storefront";
import { linkShopifyStore, saveInstallation } from "@/lib/connectors/shopify-installation";
import type { ShopifyTokens } from "@/lib/connectors/shopify-oauth";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";
import { openWpAuthState, WP_APP_ID, WP_AUTH_COOKIE } from "@/lib/connectors/wp-authorize";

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
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  wp = fakeWordPress();
  wp.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
  state.fetch = wp.fetch;
  state.cookies.clear();
  state.storefrontFetch = null;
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
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    await expect(disconnectWp(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    await expect(saveAutoTypes(siteId, ["seo_title"])).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    expect(wp.calls).toHaveLength(0);
    expect(await db.select().from(connections)).toHaveLength(0);
    expect(await db.select().from(siteSettings)).toHaveLength(0);
  });
});

describe("a paused site (over the plan's site limit)", () => {
  it("connecting and saving switches are refused with a paused flash; disconnecting stays open", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=paused"));
    await expect(startWpConnect(siteId, {}, form())).rejects.toThrow(settings("wp=paused"));
    await expect(saveAutoTypes(siteId, ["seo_title"])).rejects.toThrow(settings("auto=paused"));
    expect(wp.calls).toHaveLength(0);
    expect(await db.select().from(connections)).toHaveLength(0);
    await expect(disconnectWp(siteId)).rejects.toThrow(settings("wp=disconnected"));
  });
});

describe("switches on a paused site", () => {
  const pause = () => db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
  const connectWithSwitches = async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(saveAutoTypes(siteId, ["seo_title", "meta_description", "excerpt"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual(["seo_title", "meta_description", "excerpt"]);
  };

  it("turning types off is allowed", async () => {
    await connectWithSwitches();
    await pause();
    await expect(saveAutoTypes(siteId, ["meta_description"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual(["meta_description"]);
    await expect(saveAutoTypes(siteId, [])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual([]);
  });

  it("saving the same set changes nothing and is allowed", async () => {
    await connectWithSwitches();
    await pause();
    await expect(saveAutoTypes(siteId, ["excerpt", "seo_title", "meta_description"])).rejects.toThrow(settings("auto=saved"));
    expect(await autoTypes()).toEqual(["seo_title", "meta_description", "excerpt"]);
  });

  it("turning a type on is refused with the paused message", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(saveAutoTypes(siteId, ["seo_title"])).rejects.toThrow(settings("auto=saved"));
    await pause();
    await expect(saveAutoTypes(siteId, ["seo_title", "excerpt"])).rejects.toThrow(settings("auto=paused"));
    expect(await autoTypes()).toEqual(["seo_title"]);
  });

  it("a mix that turns one type off and another on is refused, and changes nothing", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    await expect(saveAutoTypes(siteId, ["seo_title", "meta_description"])).rejects.toThrow(settings("auto=saved"));
    await pause();
    await expect(saveAutoTypes(siteId, ["seo_title", "excerpt"])).rejects.toThrow(settings("auto=paused"));
    expect(await autoTypes()).toEqual(["seo_title", "meta_description"]);
  });

  it("bad input is still refused as invalid", async () => {
    await pause();
    await expect(saveAutoTypes(siteId, [42] as unknown as string[])).rejects.toThrow(settings("auto=invalid"));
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

describe("startWpConnect", () => {
  const start = (wpUrl: string) => {
    const fd = new FormData();
    fd.set("wpUrl", wpUrl);
    return startWpConnect(siteId, {}, fd);
  };
  const redirected = async (p: Promise<unknown>) => {
    const err = await p.then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^REDIRECT:/);
    return new URL(err!.message.slice("REDIRECT:".length));
  };

  it("sends the owner to WordPress's Approve screen with a sealed state cookie", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
    const to = await redirected(start("shop.example/wp-admin"));
    expect(to.origin + to.pathname).toBe(`${wp.origin}/wp-admin/authorize-application.php`);
    expect(to.searchParams.get("app_name")).toBe("HUI");
    expect(to.searchParams.get("app_id")).toBe(WP_APP_ID);
    const cb = new URL(to.searchParams.get("success_url")!);
    expect(cb.origin + cb.pathname).toBe("https://huiformula.com/api/wp/callback");
    expect(to.searchParams.get("reject_url")).toBe(cb.toString());

    const c = state.cookies.get(WP_AUTH_COOKIE)!;
    expect(c.opts).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/api/wp" });
    const sealed = openWpAuthState(c.value)!;
    expect(sealed).toMatchObject({ siteId, accountId: "acct", wpUrl: wp.origin });
    expect(cb.searchParams.get("state")).toBe(sealed.nonce);
    expect(await conn()).toBeUndefined();
  });

  it("refuses another host and a subfolder install before any request", async () => {
    expect(await start("https://evil.example")).toMatchObject({ error: expect.stringContaining("isn't this site"), wpUrl: "https://evil.example" });
    expect(await start("https://shop.example/blog")).toMatchObject({ error: expect.stringContaining("subfolder") });
    expect(await start("   ")).toEqual({ error: "Enter your WordPress address." });
    expect(wp.calls).toHaveLength(0);
    expect(state.cookies.size).toBe(0);
  });

  it("explains when the site has Application Passwords turned off", async () => {
    wp = fakeWordPress({ appPasswords: false });
    state.fetch = wp.fetch;
    const res = await start(wp.origin);
    expect(res.error).toContain("Application Passwords turned off");
    expect(state.cookies.size).toBe(0);
  });

  it("in production without HUI's own address, refuses rather than trusting the Host header", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect((await start(wp.origin)).error).toContain("Application Password below");
    expect(state.cookies.size).toBe(0);
  });

  it("checks owner and beta like every other action", async () => {
    await expect(startWpConnect(otherSiteId, {}, new FormData())).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "nope@example.com", emailVerified: true };
    await expect(start(wp.origin)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
  });
});

const writing = async (id = siteId) =>
  (await db.select({ i: sites.interviewsEnabled, l: sites.articleLanguage, p: sites.articlePublishStatus }).from(sites).where(eq(sites.id, id)))[0];
const valid = { interviewsEnabled: false, articlePublishStatus: "publish" as const, articleLanguage: "pt-BR" };

describe("saveWritingSettings", () => {
  it("saves the three settings and goes back with a saved flash", async () => {
    await expect(saveWritingSettings(siteId, valid)).rejects.toThrow(settings("writing=saved"));
    expect(await writing()).toEqual({ i: false, l: "pt-BR", p: "publish" });
    await expect(saveWritingSettings(siteId, { ...valid, articleLanguage: null })).rejects.toThrow(settings("writing=saved"));
    expect((await writing()).l).toBeNull();
  });

  it("rejects an invalid language and changes nothing", async () => {
    for (const bad of ["english please", "e", "en_US", "x".repeat(36), "en-", "<b>", ""]) {
      await expect(saveWritingSettings(siteId, { ...valid, articleLanguage: bad })).rejects.toThrow(settings("writing=invalid"));
    }
    expect(await writing()).toEqual({ i: true, l: null, p: "draft" });
  });

  it("rejects an unknown publish status and a non-boolean switch", async () => {
    await expect(saveWritingSettings(siteId, { ...valid, articlePublishStatus: "scheduled" as never })).rejects.toThrow(settings("writing=invalid"));
    await expect(saveWritingSettings(siteId, { ...valid, interviewsEnabled: "yes" as never })).rejects.toThrow(settings("writing=invalid"));
    expect(await writing()).toEqual({ i: true, l: null, p: "draft" });
  });

  it("checks session, owner and paid access; another site is untouched", async () => {
    await expect(saveWritingSettings(otherSiteId, valid)).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await expect(saveWritingSettings(siteId, valid)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    state.user = null;
    await expect(saveWritingSettings(siteId, valid)).rejects.toThrow("REDIRECT:/sign-in");
    expect(await writing()).toEqual({ i: true, l: null, p: "draft" });
    expect(await writing(otherSiteId)).toEqual({ i: true, l: null, p: "draft" });
  });

  it("stays open on a paused site (it spends nothing)", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(saveWritingSettings(siteId, valid)).rejects.toThrow(settings("writing=saved"));
  });
});

const voiceForm = (over: Record<string, string> = {}) => {
  const fd = new FormData();
  fd.set("voice", "My voice");
  fd.set("story", "My story");
  for (const [k, v] of Object.entries(over)) fd.set(k, v);
  return fd;
};
const versionOf = async () => (await getProfile(db, siteId)).updatedAt.toISOString();

describe("saveVoiceStory", () => {
  it("saves with the version the page loaded and returns the new version", async () => {
    const res = await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: await versionOf() }));
    expect(res).toMatchObject({ status: "saved" });
    const p = await getProfile(db, siteId);
    expect(p).toMatchObject({ voice: "My voice", story: "My story" });
    expect(p.ownerEditedAt).toBeInstanceOf(Date);
    expect((res as { updatedAt: string }).updatedAt).toBe(p.updatedAt.toISOString());
  });

  it("returns stale with the current text when the files changed, saving nothing", async () => {
    const loaded = await versionOf();
    await db.update(siteWritingProfiles).set({ voice: "AI voice", story: "AI story", updatedAt: new Date(Date.now() + 5_000) }).where(eq(siteWritingProfiles.siteId, siteId));
    const res = await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: loaded }));
    expect(res).toEqual({ status: "stale", voice: "AI voice", story: "AI story", updatedAt: await versionOf() });
    expect((await getProfile(db, siteId)).voice).toBe("AI voice");
  });

  it("a save after a skipped (full) AI append is stale, then succeeds with the returned version", async () => {
    const loaded = await versionOf();
    await db.update(siteWritingProfiles).set({ fullSince: new Date(), updatedAt: new Date(Date.now() + 5_000) }).where(eq(siteWritingProfiles.siteId, siteId));
    const stale = await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: loaded }));
    expect(stale.status).toBe("stale");
    const again = await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: (stale as { updatedAt: string }).updatedAt }));
    expect(again.status).toBe("saved");
  });

  it("refuses text over the caps", async () => {
    const v = await versionOf();
    expect(await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: v, voice: "v".repeat(VOICE_CAP + 1) }))).toEqual({ status: "too_long" });
    expect(await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: v, story: "s".repeat(STORY_CAP + 1) }))).toEqual({ status: "too_long" });
    expect((await getProfile(db, siteId)).ownerEditedAt).toBeNull();
  });

  it("malformed input goes back invalid", async () => {
    await expect(saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: "not a date" }))).rejects.toThrow(settings("voice=invalid"));
    const fd = new FormData();
    fd.set("expectedUpdatedAt", await versionOf());
    await expect(saveVoiceStory(siteId, null, fd)).rejects.toThrow(settings("voice=invalid"));
  });

  it("checks owner and paid access, and stays open on a paused site", async () => {
    const v = await versionOf();
    await expect(saveVoiceStory(otherSiteId, null, voiceForm({ expectedUpdatedAt: v }))).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await expect(saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: v }))).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    expect((await saveVoiceStory(siteId, null, voiceForm({ expectedUpdatedAt: v }))).status).toBe("saved");
  });
});

describe("rebuildVoice", () => {
  beforeEach(async () => {
    enqueue.buildVoice.mockClear();
    await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
  });
  const voiceRun = (status: "queued" | "running" | "succeeded" | "failed") =>
    db.insert(runs).values({ siteId, type: "voice", mode: "paid", status, tokenBudget: 30_000 });

  it("repeats before a run exists share one key; a new key appears after a run has ended", async () => {
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=rebuilding"));
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=rebuilding"));
    const calls = enqueue.buildVoice.mock.calls as unknown as [string, string, { rebuild: boolean }][];
    expect(calls[0][0]).toBe(siteId);
    expect(calls[0][1]).toBe(`build-voice:${siteId}:rebuild:none`);
    expect(calls[0][2]).toEqual({ rebuild: true });
    expect(calls[1][1]).toBe(calls[0][1]);
    const [run] = await voiceRun("succeeded").returning({ id: runs.id });
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=rebuilding"));
    expect(calls[2][1]).toBe(`build-voice:${siteId}:rebuild:${run.id}`);
    expect(calls[2][1]).not.toBe(calls[0][1]);
  });

  it("is refused after an owner edit", async () => {
    const p = await getProfile(db, siteId);
    await saveOwnerProfile(db, siteId, { voice: "mine", story: "", expectedUpdatedAt: p.updatedAt });
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=edited"));
    expect(enqueue.buildVoice).not.toHaveBeenCalled();
  });

  it("is refused while a voice run is queued or running, allowed after one finished", async () => {
    await voiceRun("running");
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=busy"));
    await db.delete(runs).where(eq(runs.siteId, siteId));
    await voiceRun("queued");
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=busy"));
    await db.delete(runs).where(eq(runs.siteId, siteId));
    await voiceRun("failed");
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=rebuilding"));
    expect(enqueue.buildVoice).toHaveBeenCalledTimes(1);
  });

  it("is refused on a paused site and without an AI key", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=paused"));
    await db.update(sites).set({ pausedAt: null }).where(eq(sites.id, siteId));
    await db.delete(aiCredentials);
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=no_key"));
    expect(enqueue.buildVoice).not.toHaveBeenCalled();
  });

  it("checks session, owner and paid access", async () => {
    await expect(rebuildVoice(otherSiteId)).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await expect(rebuildVoice(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    state.user = null;
    await expect(rebuildVoice(siteId)).rejects.toThrow("REDIRECT:/sign-in");
    expect(enqueue.buildVoice).not.toHaveBeenCalled();
  });

  it("a hand-off failure goes back with a failed flash", async () => {
    enqueue.buildVoice.mockRejectedValueOnce(new Error("trigger down: secret"));
    await expect(rebuildVoice(siteId)).rejects.toThrow(settings("voice=failed"));
  });
});

const storefrontForm = (password: string) => {
  const fd = new FormData();
  fd.set("storefrontPassword", password);
  return fd;
};
const storedStorefrontPassword = async (id = siteId) =>
  (await db.select().from(siteSettings).where(eq(siteSettings.siteId, id)))[0]?.storefrontPasswordEnc ?? null;

describe("saveStorefrontPassword without a Shopify store", () => {
  it("a site without a Shopify connection cannot save one", async () => {
    const sf = fakeStorefront();
    state.storefrontFetch = sf.fetch;
    expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({
      error: "A storefront password is only used for a site connected to a Shopify store.",
    });
    // A WordPress site is no different.
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toMatchObject({ error: expect.any(String) });
    expect(sf.calls).toHaveLength(0);
    expect(await storedStorefrontPassword()).toBeNull();
  });
});

describe("disconnectShopifyAction on a site without a Shopify link", () => {
  it("changes nothing and says nothing about Shopify", async () => {
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settings("wp=connected"));
    const before = await conn();
    await expect(disconnectShopifyAction(siteId)).rejects.toThrow(new RegExp(`^REDIRECT:/sites/${siteId}/settings$`));
    expect(await conn()).toEqual(before);
  });
});

describe("Shopify connection actions", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  let shop: FakeShopify;
  const settingsOf = (q: string) => `REDIRECT:/sites/${siteId}/settings?${q}`;

  beforeEach(async () => {
    shop = fakeShopify();
    shop.store.shopInfo.primaryHost = "shop.example";
    state.shopFetch = shop.fetch;
    vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
    const tokens: ShopifyTokens = {
      accessToken: shop.store.accessToken,
      refreshToken: shop.store.refreshToken,
      scope: shop.store.scope,
      scopes: shop.store.scope.split(","),
      accessExpiresAt: new Date(Date.now() + 3600_000),
      refreshExpiresAt: new Date(Date.now() + 90 * 86400_000),
    };
    expect((await saveInstallation(db, { shop: SHOP, tokens, appId: shop.store.clientId }, shop.fetch)).ok).toBe(true);
    expect(await linkShopifyStore(db, { accountId: "acct", siteId, shop: SHOP })).toEqual({ ok: true });
    await db.insert(siteSettings).values({ siteId, autoTypes: ["seo_title"] });
    shop.calls.length = 0;
  });

  it("disconnectShopifyAction rejects a non-owner (404)", async () => {
    await expect(disconnectShopifyAction(otherSiteId)).rejects.toThrow("NOT_FOUND");
    await expect(disconnectShopifyAction("not-a-uuid")).rejects.toThrow("NOT_FOUND");
    state.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    await expect(disconnectShopifyAction(siteId)).rejects.toThrow("NOT_FOUND");
    expect((await conn()).status).toBe("active");
    state.user = null;
    await expect(disconnectShopifyAction(siteId)).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent(`/sites/${siteId}/settings`)}`);
    expect((await conn()).status).toBe("active");
  });

  it("works on a paused site and for a store without a plan", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    await expect(disconnectShopifyAction(siteId)).rejects.toThrow(settingsOf("shopify=disconnected"));
    const row = await conn();
    expect(row).toMatchObject({ platform: "shopify", status: "disconnected", capabilities: [] });
    expect(await autoTypes()).toEqual([]);
    // The app stays installed: the installation and its tokens are untouched, and Shopify isn't called.
    const [install] = await db.select().from(shopifyInstallations);
    expect(install.status).toBe("active");
    expect(install.accessEnc).not.toBe("");
    expect(shop.calls).toHaveLength(0);
  });

  it("checkShopifyAction re-reads the store; owner only; allowed while paused and unpaid", async () => {
    await expect(checkShopifyAction(otherSiteId)).rejects.toThrow("NOT_FOUND");
    expect(shop.calls).toHaveLength(0);
    await db.update(connections).set({ lastCheckedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(connections.siteId, siteId));
    shop.store.shopInfo.name = "Renamed Store";
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    await expect(checkShopifyAction(siteId)).rejects.toThrow(settingsOf("shopify=checked"));
    expect(shop.graphqlCalls().map((c) => c.operation)).toEqual(["HuiShopRefresh"]);
    expect((await conn()).lastCheckedAt!.getTime()).toBeGreaterThan(new Date("2026-01-02T00:00:00Z").getTime());
    const [install] = await db.select().from(shopifyInstallations);
    expect(install.shopName).toBe("Renamed Store");
  });

  it("connectWp and startWpConnect refuse a site with a live Shopify link", async () => {
    expect(await connectWp(siteId, {}, form())).toMatchObject({ error: SHOPIFY_FIRST_MESSAGE });
    const fd = new FormData();
    fd.set("wpUrl", wp.origin);
    expect(await startWpConnect(siteId, {}, fd)).toMatchObject({ error: SHOPIFY_FIRST_MESSAGE });
    expect(wp.calls).toHaveLength(0);
    expect(state.cookies.size).toBe(0);
    expect((await conn()).platform).toBe("shopify");
  });

  it("after Shopify is disconnected, WordPress can connect and the row keeps no store", async () => {
    await expect(disconnectShopifyAction(siteId)).rejects.toThrow(settingsOf("shopify=disconnected"));
    await expect(connectWp(siteId, {}, form())).rejects.toThrow(settingsOf("wp=connected"));
    expect(await conn()).toMatchObject({ platform: "wordpress", status: "active", shopDomain: null });
  });

  it("disconnectWp leaves a Shopify connection alone", async () => {
    await expect(disconnectWp(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    expect(await conn()).toMatchObject({ platform: "shopify", status: "active" });
    expect(await autoTypes()).toEqual(["seo_title"]);
  });

  describe("removeSite on a Shopify-linked site", () => {
    const confirmShop = () => {
      const fd = new FormData();
      fd.set("confirm", "shop.example");
      return fd;
    };

    it("a site whose store carries the plan is not removed", async () => {
      await db.update(shopifyInstallations).set({ billingStatus: "active", billingCheckedAt: new Date() });
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      expect(await removeSite(siteId, {}, confirmShop())).toEqual({ error: "This store carries your HUI plan. Cancel the plan on the Billing page first." });
      expect(await db.select().from(sites).where(eq(sites.id, siteId))).toHaveLength(1);
      expect(await db.select().from(shopifyInstallations)).toHaveLength(1);
    });

    it("after Cancel plan the merchant can remove the site; the store's tokens go, its content is untouched", async () => {
      await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(Date.now() + 86_400_000) });
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      await expect(removeSite(siteId, {}, confirmShop())).rejects.toThrow("REDIRECT:/dashboard");
      expect(await db.select().from(sites).where(eq(sites.id, siteId))).toHaveLength(0);
      expect(await db.select().from(connections).where(eq(connections.shopDomain, SHOP))).toHaveLength(0);
      // HUI only asked Shopify whether a charge is active (no write, no uninstall). With no link left anywhere, the
      // installation and its tokens go: opening the app from Shopify admin installs it afresh.
      expect(shop.calls.map((c) => c.operation)).toEqual(["HuiAppSubscriptions"]);
      expect(await db.select().from(shopifyInstallations)).toHaveLength(0);
    });

    it("Shopify can't say whether a waiting charge was approved: the site stays, with the reason", async () => {
      await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(Date.now() + 86_400_000) });
      await db.update(shopifyInstallations).set({ billingPendingSubscriptionId: "gid://shopify/AppSubscription/9", billingPendingCreatedAt: new Date() });
      shop.store.graphqlStatuses = [503, 503, 503];
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      expect(await removeSite(siteId, {}, confirmShop())).toEqual({
        error: "HUI couldn't check with Shopify whether this store still has a charge. Nothing was removed. Try again in a minute.",
      });
      expect(await db.select().from(sites).where(eq(sites.id, siteId))).toHaveLength(1);
    });

    it("a Shopify-only merchant whose store has no plan can't remove it", async () => {
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      await expect(removeSite(siteId, {}, confirmShop())).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
      expect(await db.select().from(sites).where(eq(sites.id, siteId))).toHaveLength(1);
      expect((await conn()).status).toBe("active");
    });
  });

  describe("saveStorefrontPassword", () => {
    let sf: FakeStorefront;
    beforeEach(() => {
      sf = fakeStorefront({ host: "shop.example" });
      state.storefrontFetch = sf.fetch;
    });

    it("checks the password against the storefront, then stores it encrypted", async () => {
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
      const enc = await storedStorefrontPassword();
      expect(enc).not.toBeNull();
      expect(enc).not.toContain(sf.store.password);
      expect(decryptSecret(enc!, SECRET_CONTEXT.storefrontPassword(siteId))).toBe(sf.store.password);
      // Only the store's own storefront host was asked; the automatic types are untouched.
      expect(new Set(sf.calls.map((c) => c.host))).toEqual(new Set(["shop.example"]));
      expect(await autoTypes()).toEqual(["seo_title"]);
    });

    it("a wrong password is reported and nothing is stored", async () => {
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm("not it"))).toEqual({ error: "That password didn't open the storefront." });
      expect(await storedStorefrontPassword()).toBeNull();
      // A saved password stays as it was after a wrong one.
      await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password));
      const before = await storedStorefrontPassword();
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm("not it"))).toEqual({ error: "That password didn't open the storefront." });
      expect(await storedStorefrontPassword()).toBe(before);
    });

    it("a storefront that isn't locked, or can't be reached, stores nothing", async () => {
      sf.store.locked = false;
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm("anything"))).toEqual({
        error: "Your storefront isn't behind a password, so HUI doesn't need one.",
      });
      sf.store.locked = true;
      sf.store.down = true;
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({
        error: "HUI couldn't reach your storefront to check the password. Try again in a few minutes.",
      });
      expect(await storedStorefrontPassword()).toBeNull();
    });

    it("refuses an over-long or missing value without asking the storefront", async () => {
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm("x".repeat(201)))).toEqual({ error: "That password is too long." });
      expect(await saveStorefrontPassword(siteId, {}, new FormData())).toEqual({ error: "Enter the storefront password." });
      expect(sf.calls).toHaveLength(0);
    });

    it("an empty value clears it", async () => {
      await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password));
      sf.calls.length = 0;
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(""))).toEqual({ saved: false });
      expect(await storedStorefrontPassword()).toBeNull();
      expect(sf.calls).toHaveLength(0);
    });

    it("owner and session only: another account is a 404; allowed while paused and without a plan", async () => {
      await expect(saveStorefrontPassword(otherSiteId, {}, storefrontForm(sf.store.password))).rejects.toThrow("NOT_FOUND");
      state.user = null;
      await expect(saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).rejects.toThrow("REDIRECT:/sign-in");
      expect(sf.calls).toHaveLength(0);
      await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
    });

    const lockedAudit = async (reason = STOREFRONT_LOCKED_MESSAGE) => {
      const [run] = await db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "succeeded", tokenBudget: 1 }).returning();
      await db.insert(auditReports).values({
        runId: run.id, score: null, partial: true, categoryScores: {}, actionPlan: [],
        notMeasured: reason ? [{ category: "technical", reason }] : [],
      });
      return run.id;
    };
    const audits = async () => db.select().from(runs).where(and(eq(runs.siteId, siteId), eq(runs.type, "audit")));

    it("saving the storefront password re-runs a first audit that hit the lock", async () => {
      const first = await lockedAudit();
      // A daily check that also met the lock doesn't count as a run that read pages.
      const [daily] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", status: "succeeded", tokenBudget: 1 }).returning();
      await db.insert(dailyReadouts).values({ runId: daily.id, siteId, data: { notMeasured: [{ what: "Site checks", reason: STOREFRONT_LOCKED_MESSAGE }] } });
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
      const after = await audits();
      expect(after).toHaveLength(2);
      expect(after.find((r) => r.id !== first)).toMatchObject({ type: "audit", mode: "beta", status: "queued" });
      // Once: saving again while that audit waits queues nothing more.
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
      expect(await audits()).toHaveLength(2);
    });

    it("it doesn't re-run when a real audit already exists", async () => {
      await lockedAudit();
      await lockedAudit(""); // an audit that read pages
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
      expect(await audits()).toHaveLength(2);
    });

    it("a site without paid access gets no new audit from a saved password", async () => {
      await lockedAudit();
      state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
      expect(await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password))).toEqual({ saved: true });
      expect(await audits()).toHaveLength(1);
    });

    it("the saved password never reaches the client", async () => {
      const result = await saveStorefrontPassword(siteId, {}, storefrontForm(sf.store.password));
      const enc = (await storedStorefrontPassword())!;
      const summary = await getConnectionSummary(db, siteId);
      expect(summary).toMatchObject({ platform: "shopify", storefrontPasswordSaved: true });
      const html = renderToStaticMarkup(createElement(ConnectionCard, { siteId, siteUrl: "https://shop.example/", summary }));
      expect(html).toContain("Storefront password saved");
      for (const leaked of [JSON.stringify(result), JSON.stringify(summary), html]) {
        expect(leaked).not.toContain(sf.store.password);
        expect(leaked).not.toContain(enc);
        expect(leaked).not.toContain(sf.cookie);
      }
    });
  });
});

describe("removeSite", () => {
  const confirm = (v: string) => {
    const fd = new FormData();
    fd.set("confirm", v);
    return fd;
  };
  const siteIds = async () => (await db.select({ id: sites.id }).from(sites)).map((r) => r.id).sort();

  it("removes the site once its domain is typed (case and spaces ignored), then goes to the dashboard", async () => {
    await expect(removeSite(siteId, {}, confirm("  Shop.Example "))).rejects.toThrow("REDIRECT:/dashboard");
    // The sidebar (shared app layout) drops the removed domain without a page refresh.
    expect(revalidatePath).toHaveBeenCalledWith("/", "layout");
    expect(await siteIds()).toEqual([otherSiteId]);
  });

  it("a wrong confirmation removes nothing", async () => {
    expect(await removeSite(siteId, {}, confirm("other.example"))).toEqual({ error: "Type shop.example to confirm." });
    expect(await siteIds()).toHaveLength(2);
  });

  it("another account's site: not found, nothing removed", async () => {
    await expect(removeSite(otherSiteId, {}, confirm("other.example"))).rejects.toThrow("NOT_FOUND");
    expect(await siteIds()).toHaveLength(2);
  });

  it("without paid access: back to settings, nothing removed", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "");
    await expect(removeSite(siteId, {}, confirm("shop.example"))).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
    expect(await siteIds()).toHaveLength(2);
  });

  it("while something runs on the site: says so, nothing removed", async () => {
    await db.insert(runs).values({ siteId, type: "article", mode: "paid", status: "running", tokenBudget: 1 });
    expect((await removeSite(siteId, {}, confirm("shop.example"))).error).toMatch(/Something is running on this site/);
    expect(await siteIds()).toHaveLength(2);
  });
});
