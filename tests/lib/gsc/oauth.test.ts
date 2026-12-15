import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { gscConnections, gscDailyTotals, gscWindows, sites } from "@/lib/db/schema";
import { buildAuthUrl, emailFromIdToken, isGscBetaUser, pickProperty, signState, verifyState } from "@/lib/gsc/oauth";
import { createTestDb } from "../../helpers/db";

const state: { db: Db; user: { id: string; email: string; emailVerified: boolean } | null } = { db: undefined as never, user: null };
vi.mock("@/lib/db/client", () => ({ db: new Proxy({}, { get: (_t, k) => Reflect.get(state.db, k) }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));

import { GET as connect } from "@/app/api/gsc/connect/route";
import { GET as callback } from "@/app/api/gsc/callback/route";
import { POST as disconnect } from "@/app/api/gsc/disconnect/route";

const REFRESH = "1//refresh-token-secret";
const SCOPES = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/webmasters.readonly";
const ACCESS = "ya29.access-token-secret";

function idToken(payload: object): string {
  return `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
}

beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-test-secret-test-secret");
  vi.stubEnv("BETTER_AUTH_URL", "https://hui.test");
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_GSC_BETA_EMAILS", " Owner@Example.com , other@x.com");
  vi.stubEnv("GSC_GOOGLE_CLIENT_ID", "cid");
  vi.stubEnv("GSC_GOOGLE_CLIENT_SECRET", "csecret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("pickProperty", () => {
  const origin = "https://example.com";
  it("prefers the domain property", () => {
    expect(
      pickProperty("example.com", origin, [
        { siteUrl: "https://example.com/", permissionLevel: "siteOwner" },
        { siteUrl: "sc-domain:example.com", permissionLevel: "siteFullUser" },
      ]),
    ).toBe("sc-domain:example.com");
  });
  it("falls back to the URL-prefix property for the origin", () => {
    expect(pickProperty("example.com", origin, [{ siteUrl: "https://example.com/", permissionLevel: "siteOwner" }, { siteUrl: "https://www.example.com/", permissionLevel: "siteOwner" }])).toBe("https://example.com/");
  });
  it("ignores unverified entries", () => {
    expect(pickProperty("example.com", origin, [{ siteUrl: "sc-domain:example.com", permissionLevel: "siteUnverifiedUser" }])).toBeNull();
  });
  it("returns null when nothing matches", () => {
    expect(pickProperty("example.com", origin, [{ siteUrl: "sc-domain:other.com", permissionLevel: "siteOwner" }])).toBeNull();
  });
});

describe("isGscBetaUser", () => {
  it("is case and whitespace insensitive", () => {
    expect(isGscBetaUser("owner@example.com")).toBe(true);
    expect(isGscBetaUser("  OTHER@x.com ")).toBe(true);
    expect(isGscBetaUser("nobody@x.com")).toBe(false);
  });
  it("is false for everyone when unset or empty", () => {
    vi.stubEnv("HUI_GSC_BETA_EMAILS", "");
    expect(isGscBetaUser("")).toBe(false);
    expect(isGscBetaUser("owner@example.com")).toBe(false);
  });
});

describe("state cookie", () => {
  it("round-trips", () => {
    const { cookie, nonce } = signState("s1", "a1");
    expect(verifyState(cookie)).toMatchObject({ siteId: "s1", accountId: "a1", nonce });
  });
  it("rejects tampered payloads and signatures", () => {
    const { cookie } = signState("s1", "a1");
    const [p, sig] = cookie.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, "base64url").toString()), siteId: "s2" })).toString("base64url");
    expect(verifyState(`${forged}.${sig}`)).toBeNull();
    expect(verifyState(`${p}.${sig!.slice(0, -2)}AA`)).toBeNull();
    expect(verifyState("garbage")).toBeNull();
    expect(verifyState(undefined)).toBeNull();
  });
  it("rejects expired state", () => {
    const { cookie } = signState("s1", "a1", Date.now() - 11 * 60_000);
    expect(verifyState(cookie)).toBeNull();
  });
});

describe("buildAuthUrl / id_token", () => {
  it("requests offline consent with the R11 scopes", () => {
    const u = new URL(buildAuthUrl({ siteId: "s1", state: "n" }));
    expect(u.searchParams.get("scope")).toBe("openid email https://www.googleapis.com/auth/webmasters.readonly");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent");
    expect(u.searchParams.get("redirect_uri")).toBe("https://hui.test/api/gsc/callback");
    expect(u.searchParams.get("client_id")).toBe("cid");
  });
  it("requires a verified email in the id_token", () => {
    expect(emailFromIdToken(idToken({ email: "a@b.com", email_verified: true }))).toBe("a@b.com");
    expect(emailFromIdToken(idToken({ email: "a@b.com", email_verified: false }))).toBeNull();
    expect(emailFromIdToken(undefined)).toBeNull();
  });
});

describe("routes", () => {
  let siteId: string;
  beforeEach(async () => {
    state.db = await createTestDb();
    state.user = { id: "owner", email: "owner@example.com", emailVerified: true };
    const [site] = await state.db.insert(sites).values({ accountId: "owner", url: "https://example.com", domain: "example.com" }).returning();
    siteId = site!.id;
  });

  const connectReq = (id: string) => connect(new Request(`https://hui.test/api/gsc/connect?siteId=${id}`));

  it("connect: 404 for non-owners, 403 for non-beta, signed cookie for beta owners", async () => {
    state.user = { id: "intruder", email: "owner@example.com", emailVerified: true };
    expect((await connectReq(siteId)).status).toBe(404);
    state.user = { id: "owner", email: "nobody@x.com", emailVerified: true };
    expect((await connectReq(siteId)).status).toBe(403);
    state.user = { id: "owner", email: "owner@example.com", emailVerified: true };
    const res = await connectReq(siteId);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("accounts.google.com");
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/gsc_state=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(setCookie).toMatch(/Path=\/api\/gsc/);
    expect(setCookie).toMatch(/Max-Age=600/);
  });

  async function startFlow(): Promise<{ cookie: string; nonce: string }> {
    const res = await connectReq(siteId);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const nonce = new URL(res.headers.get("location")!).searchParams.get("state")!;
    return { cookie, nonce };
  }

  function mockGoogle(tokens: object, sitesBody: object = { siteEntry: [{ siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" }] }) {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes("/token")) return Response.json(tokens);
      if (u.includes("webmasters")) return Response.json(sitesBody);
      return new Response("", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const cb = (cookie: string, nonce: string) =>
    callback(new Request(`https://hui.test/api/gsc/callback?code=abc&state=${nonce}`, { headers: { cookie } }));

  it("callback stores an encrypted token and never exposes it", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: true }) });
    const { cookie, nonce } = await startFlow();
    const res = await cb(cookie, nonce);
    const location = res.headers.get("location")!;
    expect(location).toBe(`https://hui.test/sites/${siteId}/settings?gsc=connected`);
    expect(res.headers.get("set-cookie")).toMatch(/gsc_state=;.*Max-Age=0/i);
    const body = await res.text();
    for (const secret of [REFRESH, ACCESS]) {
      expect(location).not.toContain(secret);
      expect(body).not.toContain(secret);
    }
    const [row] = await state.db.select().from(gscConnections).where(eq(gscConnections.siteId, siteId));
    expect(row).toMatchObject({ googleEmail: "g@example.com", property: "sc-domain:example.com", status: "active", accountId: "owner" });
    expect(row!.refreshTokenEnc).not.toContain(REFRESH);
    expect(row!.refreshTokenEnc.startsWith("v2:")).toBe(true);
    expect(decryptSecret(row!.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(siteId))).toBe(REFRESH);
  });

  it("callback stores nothing when webmasters.readonly was not granted", async () => {
    mockGoogle({ scope: "openid email", access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: true }) });
    const { cookie, nonce } = await startFlow();
    expect((await cb(cookie, nonce)).headers.get("location")).toBe(`https://hui.test/sites/${siteId}/settings?gsc=scope_denied`);
    expect(await state.db.select().from(gscConnections)).toHaveLength(0);
  });

  it("callback redirects ?gsc=no_property with a null property when none matches", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: true }) }, { siteEntry: [] });
    const { cookie, nonce } = await startFlow();
    expect((await cb(cookie, nonce)).headers.get("location")).toBe(`https://hui.test/sites/${siteId}/settings?gsc=no_property`);
    const [row] = await state.db.select().from(gscConnections);
    expect(row!.property).toBeNull();
  });

  it("callback stores nothing without a refresh token or verified email", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, id_token: idToken({ email: "g@example.com", email_verified: true }) });
    let flow = await startFlow();
    expect((await cb(flow.cookie, flow.nonce)).headers.get("location")).toBe(`https://hui.test/sites/${siteId}/settings?gsc=error`);
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: false }) });
    flow = await startFlow();
    expect((await cb(flow.cookie, flow.nonce)).headers.get("location")).toContain("gsc=error");
    expect(await state.db.select().from(gscConnections)).toHaveLength(0);
  });

  it("callback rejects a missing cookie, wrong nonce, and another account's state", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: true }) });
    const { cookie, nonce } = await startFlow();
    expect((await cb("", nonce)).status).toBe(400);
    expect((await cb(cookie, "wrong")).status).toBe(400);
    state.user = { id: "intruder", email: "owner@example.com", emailVerified: true };
    expect((await cb(cookie, nonce)).status).toBe(400);
    expect(await state.db.select().from(gscConnections)).toHaveLength(0);
  });

  it("reconnect replaces the old row and resets status", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "g@example.com", email_verified: true }) });
    await state.db.insert(gscConnections).values({ siteId, accountId: "owner", googleEmail: "old@x.com", refreshTokenEnc: "old", status: "revoked", lastError: "boom" });
    const { cookie, nonce } = await startFlow();
    await cb(cookie, nonce);
    const rows = await state.db.select().from(gscConnections);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ googleEmail: "g@example.com", status: "active", lastError: null });
  });

  async function seedGscData() {
    await state.db.insert(gscDailyTotals).values({ siteId, date: "2026-12-01", clicks: 1, impressions: 2, ctr: 0.5, position: 3 });
    await state.db.insert(gscWindows).values({ siteId, window: "current", startDate: "2026-11-01", endDate: "2026-11-28", rows: [] });
  }
  const gscDataCount = async () => (await state.db.select().from(gscDailyTotals)).length + (await state.db.select().from(gscWindows)).length;

  it("callback lowercases the stored Google email", async () => {
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idToken({ email: "Mixed.Case@Example.com", email_verified: true }) });
    const { cookie, nonce } = await startFlow();
    await cb(cookie, nonce);
    const [row] = await state.db.select().from(gscConnections);
    expect(row!.googleEmail).toBe("mixed.case@example.com");
  });

  it("callback clears stored GSC data when the property changes, keeps it when unchanged", async () => {
    const idt = idToken({ email: "g@example.com", email_verified: true });
    await state.db.insert(gscConnections).values({ siteId, accountId: "owner", googleEmail: "g@example.com", refreshTokenEnc: "x", property: "https://example.com/" });
    await seedGscData();
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idt });
    let flow = await startFlow();
    await cb(flow.cookie, flow.nonce); // picks sc-domain:example.com, differs from the stored URL-prefix property
    expect(await gscDataCount()).toBe(0);

    await seedGscData();
    mockGoogle({ scope: SCOPES, access_token: ACCESS, refresh_token: REFRESH, id_token: idt });
    flow = await startFlow();
    await cb(flow.cookie, flow.nonce); // same property again
    expect(await gscDataCount()).toBe(2);
  });

  describe("disconnect revoke policy (R12)", () => {
    const post = () => disconnect(new Request("https://hui.test/api/gsc/disconnect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ siteId }) }));
    async function seedConn(email = "g@x.com") {
      const { encryptSecret } = await import("@/lib/crypto/secrets");
      await state.db.insert(gscConnections).values({ siteId, accountId: "owner", googleEmail: email, refreshTokenEnc: encryptSecret(REFRESH) });
    }
    const revokes = (m: ReturnType<typeof mockGoogle>) => m.mock.calls.filter((c) => String(c[0]).includes("/revoke"));

    it("rejects non-JSON (415) and cross-site (403) requests and keeps the row", async () => {
      mockGoogle({});
      await seedConn();
      const send = (headers: Record<string, string>) =>
        disconnect(new Request("https://hui.test/api/gsc/disconnect", { method: "POST", headers, body: JSON.stringify({ siteId }) }));
      expect((await send({ "content-type": "text/plain" })).status).toBe(415);
      expect((await send({ "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
      expect(await state.db.select().from(gscConnections)).toHaveLength(1);
    });

    it("non-owners get 404 and the row stays", async () => {
      mockGoogle({});
      await seedConn();
      state.user = { id: "intruder", email: "x@x.com", emailVerified: true };
      expect((await post()).status).toBe(404);
      expect(await state.db.select().from(gscConnections)).toHaveLength(1);
    });

    it("dedicated client + unique email revokes and deletes", async () => {
      const m = mockGoogle({});
      await seedConn();
      expect(await (await post()).json()).toEqual({ ok: true });
      expect(revokes(m)).toHaveLength(1);
      expect(await state.db.select().from(gscConnections)).toHaveLength(0);
    });

    it("disconnect deletes the site's stored GSC data with the connection", async () => {
      mockGoogle({});
      await seedConn();
      await seedGscData();
      await post();
      expect(await gscDataCount()).toBe(0);
    });

    it("shared Google account check is case-insensitive", async () => {
      const m = mockGoogle({});
      await seedConn("g@x.com");
      const [other] = await state.db.insert(sites).values({ accountId: "owner", url: "https://b.com", domain: "b.com" }).returning();
      await state.db.insert(gscConnections).values({ siteId: other!.id, accountId: "owner", googleEmail: "G@X.com", refreshTokenEnc: "x" });
      await post();
      expect(revokes(m)).toHaveLength(0);
    });

    it("shared Google account: deletes without revoking", async () => {
      const m = mockGoogle({});
      await seedConn();
      const [other] = await state.db.insert(sites).values({ accountId: "owner", url: "https://b.com", domain: "b.com" }).returning();
      await state.db.insert(gscConnections).values({ siteId: other!.id, accountId: "owner", googleEmail: "g@x.com", refreshTokenEnc: "x" });
      await post();
      expect(revokes(m)).toHaveLength(0);
      expect(await state.db.select().from(gscConnections)).toHaveLength(1);
    });

    it("fallback (shared sign-in) client: deletes without revoking", async () => {
      vi.stubEnv("GSC_GOOGLE_CLIENT_ID", "");
      vi.stubEnv("GOOGLE_CLIENT_ID", "signin");
      const m = mockGoogle({});
      await seedConn();
      await post();
      expect(revokes(m)).toHaveLength(0);
      expect(await state.db.select().from(gscConnections)).toHaveLength(0);
    });
  });
});
