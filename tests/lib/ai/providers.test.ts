import { describe, expect, it, vi } from "vitest";
import { createGuardedAiFetch, guardedAiFetch, isAllowedBaseUrl } from "@/lib/ai/base-url";
import { BlockedRequestError, createSafeFetch, safeDispatcher } from "@/lib/crawl/safe-fetch";
import {
  getFreeTierConfig,
  getModel,
  BASE_URL_BLOCKED,
  KEY_CHECK_FAILED,
  KEY_REJECTED,
  MODEL_NOT_FOUND,
  sanitizeError,
  validateCredential,
  type ProviderConfig,
} from "@/lib/ai/providers";
import { isTestedModel } from "@/lib/ai/tested-models";

const base = { apiKey: "test-key-123", model: "some-model" };

describe("getModel", () => {
  it("returns a model for each provider", () => {
    const cfgs: ProviderConfig[] = [
      { ...base, provider: "anthropic" },
      { ...base, provider: "google" },
      { ...base, provider: "openai" },
      { ...base, provider: "openai_compatible", baseUrl: "https://example.test/v1" },
    ];
    for (const cfg of cfgs) {
      const model = getModel(cfg);
      expect(typeof model).not.toBe("string");
      expect((model as { modelId: string }).modelId).toBe(cfg.model);
    }
  });

  it("openai_compatible without baseUrl throws", () => {
    expect(() => getModel({ ...base, provider: "openai_compatible" })).toThrow(/baseUrl/);
  });
});

describe("sanitizeError", () => {
  it("redacts provided secrets and key-like patterns", () => {
    const out = sanitizeError("bad mykey sk-abc_1-2 AIzaSy-x_9 mykey", ["mykey"]);
    expect(out).toBe("bad [redacted] [redacted] [redacted] [redacted]");
  });
});

describe("validateCredential", () => {
  const cfg: ProviderConfig = { ...base, provider: "openai", apiKey: "sk-abc123" };
  const failing = (err: unknown) => (async () => { throw err; }) as never;

  it("never echoes what the provider (or the address) said: fixed copy only (I3)", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await validateCredential(cfg, failing(new Error("401 invalid key sk-abc123 <html>ami-id: i-0abc internal</html>")));
    expect(res).toEqual({ ok: false, error: KEY_CHECK_FAILED });
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/sk-abc123|ami-id/);
    spy.mockRestore();
  });

  it("says which of key, model or address to check, from the status alone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const withStatus = (statusCode: number) => Object.assign(new Error("secret body text"), { statusCode });
    expect(await validateCredential(cfg, failing(withStatus(401)))).toEqual({ ok: false, error: KEY_REJECTED });
    expect(await validateCredential(cfg, failing(withStatus(403)))).toEqual({ ok: false, error: KEY_REJECTED });
    expect(await validateCredential(cfg, failing(withStatus(404)))).toEqual({ ok: false, error: MODEL_NOT_FOUND });
    expect(await validateCredential(cfg, failing(withStatus(500)))).toEqual({ ok: false, error: KEY_CHECK_FAILED });
    expect(await validateCredential(cfg, failing(new Error("wrapped", { cause: new BlockedRequestError() })))).toEqual({ ok: false, error: BASE_URL_BLOCKED });
    vi.restoreAllMocks();
  });

  it("returns ok:true on success", async () => {
    const generate = (async () => ({ text: "pong" })) as never;
    expect(await validateCredential(cfg, generate)).toEqual({ ok: true });
  });
});

describe("guarded fetch for an owner's address (I3)", () => {
  const PUBLIC = "93.184.216.34";
  function guarded(addresses: Record<string, string[]>, reply: () => Response = () => new Response("{}", { status: 200 })) {
    const sent: { url: string; init: Record<string, unknown> }[] = [];
    const safe = createSafeFetch({
      resolve: async (host) => addresses[host] ?? [],
      fetchImpl: async (url, init) => {
        sent.push({ url, init: init as unknown as Record<string, unknown> });
        return reply();
      },
    });
    return { fetch: createGuardedAiFetch(safe), sent };
  }

  it("sends to a public https host through the pinned dispatcher, with the request as given", async () => {
    const { fetch, sent } = guarded({ "api.example.com": [PUBLIC] });
    const res = await fetch("https://api.example.com/v1/chat/completions", { method: "POST", headers: { Authorization: "Bearer k", "Content-Type": "application/json" }, body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.example.com/v1/chat/completions");
    expect(sent[0].init).toMatchObject({ method: "POST", body: '{"a":1}', redirect: "manual", dispatcher: safeDispatcher });
    expect(sent[0].init.headers).toMatchObject({ authorization: "Bearer k", "content-type": "application/json" });
  });

  it("a public-looking name that resolves to a private address is refused before anything is sent", async () => {
    const { fetch, sent } = guarded({ "rebind.example.com": ["169.254.169.254"], "mixed.example.com": [PUBLIC, "10.0.0.5"] });
    await expect(fetch("https://rebind.example.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(BlockedRequestError);
    await expect(fetch("https://mixed.example.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(BlockedRequestError);
    expect(sent).toHaveLength(0);
  });

  it.each(["http://api.example.com/v1", "https://localhost./v1", "https://127.0.0.1/v1", "https://[::1]/v1", "https://box.internal/v1", "https://api.example.com:8443/v1"])("refuses %s on every call", async (url) => {
    const { fetch, sent } = guarded({ "api.example.com": [PUBLIC], localhost: [PUBLIC], "box.internal": [PUBLIC] });
    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(BlockedRequestError);
    expect(sent).toHaveLength(0);
  });

  it("never follows a redirect (it could point inside the network)", async () => {
    const { fetch } = guarded({ "api.example.com": [PUBLIC] }, () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    await expect(fetch("https://api.example.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(BlockedRequestError);
  });

  it("isAllowedBaseUrl: public https host names only", () => {
    expect(isAllowedBaseUrl("https://openrouter.ai/api/v1")).toBe(true);
    expect(isAllowedBaseUrl("https://api.example.co.uk./v1")).toBe(true);
    for (const bad of ["", "openrouter.ai", "ftp://openrouter.ai", "http://openrouter.ai/api/v1", "https://localhost.", "https://intranet", "https://0x7f.0.0.1/"]) {
      expect(isAllowedBaseUrl(bad)).toBe(false);
    }
  });

  it("an owner's OpenAI-compatible model is built with the guarded fetch; the free tier's is not", () => {
    const owner = getModel({ ...base, provider: "openai_compatible", baseUrl: "https://example.test/v1", guardBaseUrl: true }) as unknown as { config: { fetch?: unknown } };
    const free = getModel({ ...base, provider: "openai_compatible", baseUrl: "https://example.test/v1" }) as unknown as { config: { fetch?: unknown } };
    expect(owner.config.fetch).toBe(guardedAiFetch);
    expect(free.config.fetch).toBeUndefined();
  });
});

describe("getFreeTierConfig", () => {
  const full = {
    HUI_FREE_PROVIDER: "openai",
    HUI_FREE_MODEL: "m",
    HUI_FREE_API_KEY: "k",
  };

  it("names the missing env var", () => {
    expect(() => getFreeTierConfig({ ...full, HUI_FREE_MODEL: undefined })).toThrow(/HUI_FREE_MODEL/);
    expect(() => getFreeTierConfig({ ...full, HUI_FREE_API_KEY: undefined })).toThrow(/HUI_FREE_API_KEY/);
    // A leftover base URL is ignored for a provider that doesn't take one.
    expect(getFreeTierConfig({ HUI_FREE_PROVIDER: "google", HUI_FREE_MODEL: "g", HUI_FREE_API_KEY: "k", HUI_FREE_BASE_URL: "https://openrouter.ai/api/v1" })).toEqual({ provider: "google", model: "g", apiKey: "k" });
    expect(getFreeTierConfig({ HUI_FREE_PROVIDER: "openai_compatible", HUI_FREE_MODEL: "m", HUI_FREE_API_KEY: "k", HUI_FREE_BASE_URL: "https://x.example/v1" })).toMatchObject({ baseUrl: "https://x.example/v1" });
    expect(() => getFreeTierConfig({ ...full, HUI_FREE_PROVIDER: "nope" })).toThrow(/HUI_FREE_PROVIDER/);
    expect(() => getFreeTierConfig({ ...full, HUI_FREE_PROVIDER: "openai_compatible" })).toThrow(/HUI_FREE_BASE_URL/);
  });

  it("builds a config", () => {
    expect(getFreeTierConfig({ ...full, HUI_FREE_BASE_URL: "https://x.test" })).toEqual({
      provider: "openai",
      model: "m",
      apiKey: "k",
      baseUrl: "https://x.test",
    });
  });
});

describe("isTestedModel", () => {
  it("is false for unlisted models", () => {
    expect(isTestedModel("openai", "x")).toBe(false);
  });
});
