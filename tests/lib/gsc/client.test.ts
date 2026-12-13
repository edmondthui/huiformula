import { describe, expect, it } from "vitest";
import { fetchGscData, GscRevokedError, refreshAccessToken } from "@/lib/gsc/client";

interface Call {
  url: string;
  body: Record<string, unknown>;
}

function fakeFetch(responses: { status: number; json: unknown }[]) {
  const calls: Call[] = [];
  const impl = async (url: string, init?: RequestInit) => {
    const raw = String(init?.body);
    calls.push({ url, body: raw.startsWith("{") ? JSON.parse(raw) : {} });
    const r = responses[calls.length - 1];
    return new Response(JSON.stringify(r.json), { status: r.status });
  };
  return { impl, calls };
}

const ok = (rows: unknown[]) => ({ status: 200, json: { rows } });

describe("fetchGscData", () => {
  it("makes exactly 3 calls with the specified bodies (never stored)", async () => {
    const f = fakeFetch([
      ok([{ keys: ["2026-12-01"], clicks: 5, impressions: 100, ctr: 0.05, position: 7.5 }]),
      ok([{ keys: ["q", "https://a.test/"], clicks: 3, impressions: 40, ctr: 0.075, position: 4 }]),
      ok([]),
    ]);
    const out = await fetchGscData({
      accessToken: "tok-secret",
      property: "sc-domain:a.test",
      today: "2026-12-13",
      lastStoredDate: null,
      fetchImpl: f.impl,
    });
    expect(out.calls).toBe(3);
    expect(f.calls).toHaveLength(3);
    expect(f.calls[0].url).toBe(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent("sc-domain:a.test")}/searchAnalytics/query`,
    );
    expect(f.calls[0].body).toMatchObject({ dimensions: ["date"], startDate: "2026-09-14", endDate: "2026-12-12" });
    expect(f.calls[1].body).toMatchObject({
      dimensions: ["query", "page"],
      rowLimit: 1000,
      startDate: "2026-11-13",
      endDate: "2026-12-10",
    });
    expect(f.calls[2].body).toMatchObject({
      dimensions: ["query", "page"],
      rowLimit: 1000,
      startDate: "2026-10-16",
      endDate: "2026-11-12",
    });
    expect(out.totals).toEqual([{ date: "2026-12-01", clicks: 5, impressions: 100, ctr: 0.05, position: 7.5 }]);
    expect(out.current[0]).toEqual({ query: "q", page: "https://a.test/", clicks: 3, impressions: 40, ctr: 0.075, position: 4 });
    expect(out.previous).toEqual([]);
    expect(out.windows).toEqual({
      current: { start: "2026-11-13", end: "2026-12-10" },
      previous: { start: "2026-10-16", end: "2026-11-12" },
    });
  });

  it("starts totals 3 days before lastStoredDate, floored at today-90", async () => {
    const a = fakeFetch([ok([]), ok([]), ok([])]);
    await fetchGscData({ accessToken: "t", property: "p", today: "2026-12-13", lastStoredDate: "2026-12-10", fetchImpl: a.impl });
    expect(a.calls[0].body.startDate).toBe("2026-12-07");
    const b = fakeFetch([ok([]), ok([]), ok([])]);
    await fetchGscData({ accessToken: "t", property: "p", today: "2026-12-13", lastStoredDate: "2026-01-01", fetchImpl: b.impl });
    expect(b.calls[0].body.startDate).toBe("2026-09-14");
  });

  it("never leaks the access token or body in errors", async () => {
    const f = fakeFetch([{ status: 403, json: { error: { status: "PERMISSION_DENIED", errors: [{ reason: "forbidden" }], message: "tok-secret echoed" } } }]);
    const err = await fetchGscData({
      accessToken: "tok-secret",
      property: "p",
      today: "2026-12-13",
      lastStoredDate: null,
      fetchImpl: f.impl,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("403");
    expect(msg).toContain("PERMISSION_DENIED");
    expect(msg).not.toContain("tok-secret");
  });

  it("reports calls made when an earlier call throws", async () => {
    const f = fakeFetch([ok([]), { status: 500, json: {} }]);
    await expect(
      fetchGscData({ accessToken: "t", property: "p", today: "2026-12-13", lastStoredDate: null, fetchImpl: f.impl }),
    ).rejects.toThrow("500");
    expect(f.calls).toHaveLength(2);
  });
});

describe("refreshAccessToken", () => {
  it("returns the access token", async () => {
    const f = fakeFetch([{ status: 200, json: { access_token: "new-token" } }]);
    const t = await refreshAccessToken({ refreshToken: "r", clientId: "c", clientSecret: "s", fetchImpl: f.impl as never });
    expect(t).toBe("new-token");
  });

  it("maps invalid_grant to GscRevokedError", async () => {
    const f = fakeFetch([{ status: 400, json: { error: "invalid_grant", error_description: "Token revoked" } }]);
    await expect(
      refreshAccessToken({ refreshToken: "r", clientId: "c", clientSecret: "s", fetchImpl: f.impl as never }),
    ).rejects.toBeInstanceOf(GscRevokedError);
  });

  it("other failures carry status only, never secrets", async () => {
    const f = fakeFetch([{ status: 401, json: { error: "invalid_client", error_description: "bad secret s3cret" } }]);
    const err = await refreshAccessToken({ refreshToken: "rtok", clientId: "c", clientSecret: "s3cret", fetchImpl: f.impl as never }).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).not.toContain("s3cret");
    expect((err as Error).message).not.toContain("rtok");
  });
});
