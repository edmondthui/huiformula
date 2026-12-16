import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, siteSettings, sites } from "@/lib/db/schema";
import { EXPIRED_MESSAGE, sealWpAuthState, UNUSED_PASSWORD_NOTE, WP_AUTH_COOKIE, WP_ERROR_COOKIE } from "@/lib/connectors/wp-authorize";
import { SHOPIFY_FIRST_MESSAGE } from "@/lib/connectors/connections";
import { createTestDb } from "../helpers/db";
import { fakeWordPress } from "../helpers/fake-wp";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  fetch: null as unknown,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/connectors/connections", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/connectors/connections")>();
  return {
    ...orig,
    connectWordPress: (db: Db, siteId: string, input: Parameters<typeof orig.connectWordPress>[2]) =>
      orig.connectWordPress(db, siteId, input, state.fetch as FetchLike),
    revokeAppPassword: (wpUrl: string, wpUser: string, appPassword: string) =>
      orig.revokeAppPassword(wpUrl, wpUser, appPassword, state.fetch as FetchLike),
  };
});

import { GET } from "@/app/api/wp/callback/route";

let db: Db;
let siteId: string;
let wp: ReturnType<typeof fakeWordPress>;

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  wp = fakeWordPress();
  wp.addPost({ id: 1, slug: "hello", content: "<p>Hi</p>" });
  state.fetch = wp.fetch;
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = site.id;
});

function call(params: Record<string, string>, opts: { cookie?: string | null; nonce?: string; sealed?: ReturnType<typeof sealWpAuthState> } = {}) {
  const sealed = opts.sealed ?? sealWpAuthState({ siteId, accountId: "acct", wpUrl: wp.origin });
  const cookie = opts.cookie === undefined ? sealed.cookie : opts.cookie;
  const q = new URLSearchParams({ state: opts.nonce ?? sealed.nonce, ...params });
  const headers: Record<string, string> = cookie === null ? {} : { cookie: `${WP_AUTH_COOKIE}=${cookie}` };
  return GET(new Request(`https://huiformula.com/api/wp/callback?${q}`, { headers }));
}
/** Every answer is a redirect with no password in it that clears the state cookie. */
function expectCleanRedirect(res: Response): string {
  expect(res.status).toBe(303);
  const location = res.headers.get("location")!;
  expect(location).not.toContain("password");
  expect(location).not.toContain(encodeURIComponent(wp.password));
  expect(res.headers.get("set-cookie")).toMatch(new RegExp(`${WP_AUTH_COOKIE}=;.*Max-Age=0`));
  return location;
}
const flash = (res: Response) => {
  const m = new RegExp(`${WP_ERROR_COOKIE}=([^;]*)`).exec(res.headers.get("set-cookie") ?? "");
  return m ? decodeURIComponent(m[1]) : null;
};
const approved = () => ({ site_url: wp.origin, user_login: wp.user, password: wp.password });
const conn = async () => (await db.select().from(connections).where(eq(connections.siteId, siteId)))[0];

describe("GET /api/wp/callback", () => {
  it("connects with the password WordPress sent and clears the state cookie", async () => {
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sites/${siteId}/settings?wp=connected`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const row = await conn();
    expect(row.status).toBe("active");
    expect(row.wpUrl).toBe(wp.origin);
    expect(row.wpUser).toBe(wp.user);
    // The password from the URL was swapped for a fresh one, and the delivered one deleted.
    const stored = decryptSecret(row.secretEnc!, SECRET_CONTEXT.wpPassword(siteId));
    expect(stored).not.toBe(wp.password);
    expect([...wp.state.appPasswords.values()].map((p) => p.password)).toEqual([stored]);
    expect(wp.state.appPasswordRevoked).toBe(true);
  });

  it("keeps the delivered password and still connects when rotation fails", async () => {
    wp.state.allowCreate = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sites/${siteId}/settings?wp=connected`);
    const row = await conn();
    expect(row.status).toBe("active");
    expect(decryptSecret(row.secretEnc!, SECRET_CONTEXT.wpPassword(siteId))).toBe(wp.password);
    expect(wp.state.appPasswordRevoked).toBe(false);
    expect(warn).toHaveBeenCalled();
    for (const args of warn.mock.calls) expect(String(args.join(" "))).not.toContain(wp.password);
    warn.mockRestore();
  });

  it("trims stored automatic types to what the new connection can apply", async () => {
    wp.state.caps.manage_options = false;
    await db.insert(siteSettings).values({ siteId, autoTypes: ["meta_description", "robots_txt", "llms_txt"] });
    await call(approved());
    const [s] = await db.select().from(siteSettings).where(eq(siteSettings.siteId, siteId));
    expect(s.autoTypes).toEqual(["meta_description"]);
  });

  it("reports a declined approval without connecting", async () => {
    const res = await call({ success: "false" });
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sites/${siteId}/settings?wp=rejected`);
    expect(await conn()).toBeUndefined();
  });

  it("leaves the connect error for Settings and revokes the password HUI can't use", async () => {
    wp.state.caps.edit_others_posts = false;
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sites/${siteId}/settings?wp=failed`);
    expect(res.headers.get("set-cookie")).toContain(`Path=/sites/${siteId}/settings`);
    expect(flash(res)).toBe("That WordPress user can't edit posts and pages. Use an Administrator or Editor account.");
    expect(flash(res)).not.toContain(wp.password);
    expect(wp.state.appPasswordRevoked).toBe(true);
    expect(await conn()).toBeUndefined();
  });

  it("asks the owner to remove the password when WordPress won't let HUI revoke it", async () => {
    wp.state.caps.edit_others_posts = false;
    wp.setIntercept((c) => (c.path.includes("application-passwords") ? wp.wpError(404, "rest_no_route", "No route.") : undefined));
    const res = await call(approved());
    expect(flash(res)).toBe(`That WordPress user can't edit posts and pages. Use an Administrator or Editor account.${UNUSED_PASSWORD_NOTE}`);
    expect(wp.state.appPasswordRevoked).toBe(false);
  });

  it("fails cleanly when WordPress sent no password", async () => {
    const res = await call({ site_url: wp.origin, user_login: wp.user });
    expect(expectCleanRedirect(res)).toContain("?wp=failed");
    expect(await conn()).toBeUndefined();
  });

  it("a wrong nonce (two Connect tabs, a forged link) is an expired attempt, never a connection", async () => {
    const res = await call(approved(), { nonce: "guess" });
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sites/${siteId}/settings?wp=expired`);
    expect(flash(res)).toBe(EXPIRED_MESSAGE + UNUSED_PASSWORD_NOTE);
    expect(await conn()).toBeUndefined();
  });

  it("no session: to sign-in, back to Settings, without the password in the address", async () => {
    state.user = null;
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toBe(`https://huiformula.com/sign-in?next=${encodeURIComponent(`/sites/${siteId}/settings`)}`);
    expect(await conn()).toBeUndefined();
  });

  it("a missing, junk or foreign state cookie, or another account, goes to the dashboard", async () => {
    expect(expectCleanRedirect(await call(approved(), { cookie: null }))).toBe("https://huiformula.com/dashboard");
    expect(expectCleanRedirect(await call(approved(), { cookie: "junk" }))).toBe("https://huiformula.com/dashboard");
    state.user = { id: "other", email: "beta@example.com", emailVerified: true };
    expect(expectCleanRedirect(await call(approved()))).toBe("https://huiformula.com/dashboard");
    expect(await conn()).toBeUndefined();
  });

  it("is single use: the cleared cookie makes a replay a no-op", async () => {
    const sealed = sealWpAuthState({ siteId, accountId: "acct", wpUrl: wp.origin });
    await call(approved(), { sealed });
    await db.delete(connections).where(eq(connections.siteId, siteId));
    expect(expectCleanRedirect(await call(approved(), { sealed, cookie: null }))).toBe("https://huiformula.com/dashboard");
    expect(await conn()).toBeUndefined();
  });

  it("does not connect for an owner outside the beta, and revokes the password", async () => {
    state.user = { id: "acct", email: "notbeta@example.com", emailVerified: true };
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toContain("?wp=failed");
    expect(wp.state.appPasswordRevoked).toBe(true);
    expect(await conn()).toBeUndefined();
  });

  it("does not connect a paused site, and revokes the password", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toContain("?wp=failed");
    expect(flash(res)).toMatch(/^Paused: over your plan's site limit/);
    expect(wp.state.appPasswordRevoked).toBe(true);
    expect(await conn()).toBeUndefined();
  });

  it("does not replace a live Shopify link, and revokes the password", async () => {
    await db.insert(connections).values({
      siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", wpUrl: "", wpUser: "", capabilities: ["seo_title"],
    });
    const res = await call(approved());
    expect(expectCleanRedirect(res)).toContain("?wp=failed");
    expect(flash(res)).toBe(SHOPIFY_FIRST_MESSAGE);
    expect(wp.state.appPasswordRevoked).toBe(true);
    expect(await conn()).toMatchObject({ platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com" });
  });
});
