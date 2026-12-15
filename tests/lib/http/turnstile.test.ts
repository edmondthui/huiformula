import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turnstileEnabled, verifyTurnstile } from "@/lib/http/turnstile";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  vi.stubEnv("TURNSTILE_SECRET_KEY", "secret-1");
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
});
afterEach(() => vi.unstubAllEnvs());

describe("verifyTurnstile", () => {
  it("skipped, without calling Cloudflare, when either key is unset", async () => {
    const fetch = vi.fn();
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    expect(turnstileEnabled()).toBe(false);
    expect(await verifyTurnstile("tok", "1.1.1.1", { fetch })).toBe("skipped");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "secret-1");
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
    expect(await verifyTurnstile("tok", "1.1.1.1", { fetch })).toBe("skipped");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passed: posts secret, token and remoteip to siteverify", async () => {
    const fetch = vi.fn(async () => ok({ success: true }));
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch })).toBe("passed");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ secret: "secret-1", response: "tok", remoteip: "1.2.3.4" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("omits remoteip when the client IP is unknown", async () => {
    const fetch = vi.fn(async () => ok({ success: true }));
    await verifyTurnstile("tok", "unknown", { fetch });
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).not.toHaveProperty("remoteip");
  });

  it("failed when Cloudflare rejects the token", async () => {
    const fetch = vi.fn(async () => ok({ success: false, "error-codes": ["invalid-input-response"] }));
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch })).toBe("failed");
  });

  it("failed, without calling Cloudflare, on a missing or malformed token", async () => {
    const fetch = vi.fn();
    expect(await verifyTurnstile(undefined, "1.2.3.4", { fetch })).toBe("failed");
    expect(await verifyTurnstile("", "1.2.3.4", { fetch })).toBe("failed");
    expect(await verifyTurnstile(42, "1.2.3.4", { fetch })).toBe("failed");
    expect(await verifyTurnstile("x".repeat(2049), "1.2.3.4", { fetch })).toBe("failed");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("unavailable on timeout, network error, non-2xx or a non-JSON answer", async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch: hang as unknown as typeof fetch, timeoutMs: 20 })).toBe("unavailable");
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch: vi.fn(async () => { throw new TypeError("fetch failed"); }) })).toBe("unavailable");
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch: vi.fn(async () => new Response("bad gateway", { status: 502 })) })).toBe("unavailable");
    expect(await verifyTurnstile("tok", "1.2.3.4", { fetch: vi.fn(async () => new Response("<html>", { status: 200 })) })).toBe("unavailable");
  });
});
