import { describe, expect, it } from "vitest";
import {
  getFreeTierConfig,
  getModel,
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

  it("returns ok:false with sanitized error", async () => {
    const generate = (async () => {
      throw new Error("401 invalid key sk-abc123");
    }) as never;
    const res = await validateCredential(cfg, generate);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).not.toContain("sk-abc123");
      expect(res.error).toContain("[redacted]");
    }
  });

  it("returns ok:true on success", async () => {
    const generate = (async () => ({ text: "pong" })) as never;
    expect(await validateCredential(cfg, generate)).toEqual({ ok: true });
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
