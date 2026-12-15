import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIp, rejectUnlessJsonSameOrigin } from "@/lib/http/request";

const req = (headers: Record<string, string>, url = "https://huiformula.com/api/x") =>
  new Request(url, { method: "POST", headers, body: "{}" });

afterEach(() => vi.unstubAllEnvs());

describe("clientIp", () => {
  it("prefers x-real-ip (set by Vercel)", () => {
    expect(clientIp(new Headers({ "x-real-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" }))).toBe("1.2.3.4");
  });
  it("falls back to the last x-forwarded-for hop (the one our proxy appended)", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "6.6.6.6, 7.7.7.7" }))).toBe("7.7.7.7");
    expect(clientIp(new Headers({ "x-forwarded-for": " 7.7.7.7 " }))).toBe("7.7.7.7");
  });
  it("returns unknown when nothing is set", () => {
    expect(clientIp(new Headers())).toBe("unknown");
    expect(clientIp(new Headers({ "x-real-ip": " ", "x-forwarded-for": "" }))).toBe("unknown");
  });
});

describe("rejectUnlessJsonSameOrigin", () => {
  it("allows JSON with no Origin (server-to-server, curl)", () => {
    expect(rejectUnlessJsonSameOrigin(req({ "content-type": "application/json" }))).toBeNull();
  });
  it("allows JSON with charset parameter and mixed case", () => {
    expect(rejectUnlessJsonSameOrigin(req({ "content-type": "Application/JSON; charset=utf-8" }))).toBeNull();
  });
  it("415 when content-type is missing or not JSON", async () => {
    for (const ct of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx"]) {
      const res = rejectUnlessJsonSameOrigin(req(ct ? { "content-type": ct } : {}));
      expect(res?.status).toBe(415);
      expect(await res!.json()).toEqual({ error: "unsupported_media_type" });
    }
  });
  it("allows an Origin matching BETTER_AUTH_URL", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com/");
    const r = req({ "content-type": "application/json", origin: "https://huiformula.com", host: "internal.vercel.app" }, "https://internal.vercel.app/api/x");
    expect(rejectUnlessJsonSameOrigin(r)).toBeNull();
  });
  it("allows an Origin matching the request's own host (preview deploys, local dev)", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
    const r = req({ "content-type": "application/json", origin: "http://localhost:3000", host: "localhost:3000" }, "http://localhost:3000/api/x");
    expect(rejectUnlessJsonSameOrigin(r)).toBeNull();
  });
  it("403 on a cross-site Origin, the literal null Origin, or a malformed one", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
    for (const origin of ["https://evil.example", "null", "not a url", "https://huiformula.com.evil.example"]) {
      const res = rejectUnlessJsonSameOrigin(req({ "content-type": "application/json", origin, host: "huiformula.com" }));
      expect(res?.status).toBe(403);
      expect(await res!.json()).toEqual({ error: "forbidden_origin" });
    }
  });
  it("403 when the browser says the request is cross-site, even without Origin", () => {
    const res = rejectUnlessJsonSameOrigin(req({ "content-type": "application/json", "sec-fetch-site": "cross-site" }));
    expect(res?.status).toBe(403);
  });
});
