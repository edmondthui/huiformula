import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_PASSWORDS_OFF_MESSAGE,
  buildAuthorizeUrl,
  findAuthorizeEndpoint,
  openWpAuthState,
  sealWpAuthState,
  WP_APP_ID,
  WP_AUTH_COOKIE,
  WP_AUTH_TTL_SECONDS,
  wpCallbackUrl,
} from "@/lib/connectors/wp-authorize";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { deriveSubkey, encryptSecret, openWithKey } from "@/lib/crypto/secrets";
import { fakeWordPress } from "../../helpers/fake-wp";

beforeEach(() => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
});

const base = { siteId: "s1", accountId: "a1", wpUrl: "https://shop.example" };

describe("wp auth state", () => {
  it("round-trips and carries a fresh nonce", () => {
    const now = 1_000_000;
    const a = sealWpAuthState(base, now);
    const b = sealWpAuthState(base, now);
    expect(a.nonce).not.toBe(b.nonce);
    expect(openWpAuthState(a.cookie, now + 1000)).toEqual({ ...base, nonce: a.nonce, exp: now + WP_AUTH_TTL_SECONDS * 1000 });
  });

  it("rejects expired, tampered, missing and foreign cookies", () => {
    const now = 1_000_000;
    const { cookie } = sealWpAuthState(base, now);
    expect(openWpAuthState(cookie, now + WP_AUTH_TTL_SECONDS * 1000 + 1)).toBeNull();
    const mid = Math.floor(cookie.length / 2);
    const flipped = cookie.slice(0, mid) + (cookie[mid] === "A" ? "B" : "A") + cookie.slice(mid + 1);
    expect(openWpAuthState(flipped, now)).toBeNull();
    expect(openWpAuthState(undefined, now)).toBeNull();
    expect(openWpAuthState("not-a-cookie", now)).toBeNull();
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    expect(openWpAuthState(cookie, now)).toBeNull();
  });
});

describe("wp auth state key", () => {
  it("uses an HKDF subkey: the master key itself can't open the cookie, and old master-key cookies are refused", () => {
    const { cookie } = sealWpAuthState(base, 1_000_000);
    const sealed = Buffer.from(cookie, "base64url").toString("utf8");
    const master = Buffer.from(process.env.HUI_MASTER_KEY!, "base64");
    expect(() => openWithKey(sealed, master, WP_AUTH_COOKIE)).toThrow();
    expect(openWithKey(sealed, deriveSubkey("hui/wp-state"), WP_AUTH_COOKIE)).toContain('"siteId":"s1"');
    const legacy = Buffer.from(encryptSecret(JSON.stringify({ ...base, nonce: "n", exp: 2_000_000 }))).toString("base64url");
    expect(openWpAuthState(legacy, 1_000_000)).toBeNull();
  });
});

describe("findAuthorizeEndpoint", () => {
  it("uses the endpoint WordPress reports", async () => {
    const wp = fakeWordPress();
    expect(await findAuthorizeEndpoint(wp.origin, wp.fetch)).toEqual({
      ok: true,
      url: `${wp.origin}/wp-admin/authorize-application.php`,
    });
  });

  it("refuses when Application Passwords are off", async () => {
    const wp = fakeWordPress({ appPasswords: false });
    expect(await findAuthorizeEndpoint(wp.origin, wp.fetch)).toEqual({ ok: false, error: APP_PASSWORDS_OFF_MESSAGE });
  });

  it("falls back to the default path when the index can't be read or points elsewhere", async () => {
    const fallback = { ok: true, url: "https://shop.example/wp-admin/authorize-application.php" };
    const down: FetchLike = async () => { throw new Error("ECONNRESET"); };
    expect(await findAuthorizeEndpoint("https://shop.example", down)).toEqual(fallback);
    const blocked: FetchLike = async () => new Response("<html>forbidden</html>", { status: 403 });
    expect(await findAuthorizeEndpoint("https://shop.example", blocked)).toEqual(fallback);
    const foreign: FetchLike = async () =>
      Response.json({ namespaces: [], authentication: { "application-passwords": { endpoints: { authorization: "https://evil.example/approve" } } } });
    expect(await findAuthorizeEndpoint("https://shop.example", foreign)).toEqual(fallback);
    const plainHttp: FetchLike = async () =>
      Response.json({ namespaces: [], authentication: { "application-passwords": { endpoints: { authorization: "http://shop.example/wp-admin/authorize-application.php" } } } });
    expect(await findAuthorizeEndpoint("https://shop.example", plainHttp)).toEqual(fallback);
    const noAuthKey: FetchLike = async () => Response.json({ namespaces: ["wp/v2"] });
    expect(await findAuthorizeEndpoint("https://shop.example", noAuthKey)).toEqual(fallback);
  });
});

describe("buildAuthorizeUrl", () => {
  it("asks WordPress to approve HUI and come back to the callback either way", () => {
    const cb = wpCallbackUrl("https://huiformula.com/", "n o+nce");
    expect(cb).toBe("https://huiformula.com/api/wp/callback?state=n%20o%2Bnce");
    const url = new URL(buildAuthorizeUrl("https://shop.example/wp-admin/authorize-application.php", cb));
    expect(url.origin + url.pathname).toBe("https://shop.example/wp-admin/authorize-application.php");
    expect(url.searchParams.get("app_name")).toBe("HUI");
    expect(url.searchParams.get("app_id")).toBe(WP_APP_ID);
    expect(url.searchParams.get("success_url")).toBe(cb);
    expect(url.searchParams.get("reject_url")).toBe(cb);
  });
});
