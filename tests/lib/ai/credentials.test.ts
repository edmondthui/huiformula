import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HOUSE_MONTHLY_TOKEN_CAP,
  NO_AUTO_MODELS,
  testCredential,
  deleteCredential,
  getActiveKey,
  getCredentialSummary,
  loadProviderConfig,
  monthlyTokensUsed,
  recentKeyRuns,
  saveCredential,
  NO_BASE_URL,
} from "@/lib/ai/credentials";
import type { ProviderConfig } from "@/lib/ai/providers";
import { TESTED_MODELS } from "@/lib/ai/tested-models";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, runSteps, runs, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const ok = async (_cfg?: ProviderConfig) => ({ ok: true as const });
const KEY = "sk-or-secret-abcd1234";
const input = {
  provider: "openai_compatible" as const,
  model: "google/gemini-2.5-flash-lite",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: KEY,
};

let db: Db;
beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
});

describe("saveCredential", () => {
  it("stores nothing when validation fails and returns the validator error", async () => {
    const res = await saveCredential(db, "acc1", input, async () => ({ ok: false, error: "bad key [redacted]" }));
    expect(res).toEqual({ ok: false, error: "bad key [redacted]" });
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
  });

  it("encrypts the key and stores last4", async () => {
    expect(await saveCredential(db, "acc1", input, ok)).toEqual({ ok: true });
    const [row] = await db.select().from(aiCredentials);
    expect(row.keyEnc).not.toBe(KEY);
    expect(row.keyEnc).not.toContain(KEY);
    expect(row.keyLast4).toBe("1234");
    expect(row.validatedAt).toBeInstanceOf(Date);
  });

  it("keeps the stored key when apiKey is omitted and re-validates with the new model", async () => {
    await saveCredential(db, "acc1", input, ok);
    const validate = vi.fn(ok);
    const res = await saveCredential(db, "acc1", { ...input, apiKey: undefined, model: "other/model" }, validate);
    expect(res).toEqual({ ok: true });
    expect(validate.mock.calls[0][0]).toMatchObject({ apiKey: KEY, model: "other/model" });
    const cfg = await loadProviderConfig(db, "acc1", "default", null);
    expect(cfg).toMatchObject({ apiKey: KEY, model: "other/model" });
  });

  it("refuses an omitted key when none is stored", async () => {
    const res = await saveCredential(db, "acc1", { ...input, apiKey: undefined }, ok);
    expect(res.ok).toBe(false);
  });

  it("refuses an http:// base URL for openai_compatible", async () => {
    const validate = vi.fn(ok);
    const res = await saveCredential(db, "acc1", { ...input, baseUrl: "http://openrouter.ai/api/v1" }, validate);
    expect(res.ok).toBe(false);
    expect(validate).not.toHaveBeenCalled();
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
  });

  it("refuses a missing base URL for openai_compatible", async () => {
    expect((await saveCredential(db, "acc1", { ...input, baseUrl: undefined }, ok)).ok).toBe(false);
  });
});

describe("saveCredential safety", () => {
  it("refuses a changed baseUrl without a key and never validates with the stored key", async () => {
    await saveCredential(db, "acc1", input, ok);
    const validate = vi.fn(ok);
    const res = await saveCredential(db, "acc1", { ...input, apiKey: undefined, baseUrl: "https://evil.example.com/v1" }, validate);
    expect(res).toEqual({ ok: false, error: "Enter your API key again when you change the provider or address." });
    expect(validate).not.toHaveBeenCalled();
  });

  it("refuses a changed provider without a key", async () => {
    await saveCredential(db, "acc1", input, ok);
    const validate = vi.fn(ok);
    const res = await saveCredential(db, "acc1", { provider: "openai", model: "m", apiKey: undefined }, validate);
    expect(res.ok).toBe(false);
    expect(validate).not.toHaveBeenCalled();
  });

  it("allows a model-only change without a key and keeps the key", async () => {
    await saveCredential(db, "acc1", input, ok);
    const [before] = await db.select().from(aiCredentials);
    expect(await saveCredential(db, "acc1", { ...input, apiKey: undefined, model: "other/model" }, ok)).toEqual({ ok: true });
    const [after] = await db.select().from(aiCredentials);
    expect(after.keyLast4).toBe(before.keyLast4);
    expect(after.model).toBe("other/model");
    expect((await loadProviderConfig(db, "acc1", "default", null))?.apiKey).toBe(KEY);
  });

  it.each([
    "https://localhost/v1",
    "https://localhost./v1",
    "https://LOCALHOST../v1",
    "https://app.localhost/v1",
    "https://127.0.0.1/v1",
    "https://10.0.0.5/v1",
    "https://169.254.169.254/latest/meta-data/",
    "https://8.8.8.8/v1",
    "https://2130706433/v1",
    "https://[::1]/v1",
    "https://[fd00::1]/v1",
    "https://box.local/v1",
    "https://box.local./v1",
    "https://db.internal/v1",
    "https://db.internal./v1",
    "https://metadata/v1",
    "https://router.lan/v1",
    "https://openrouter.ai:8443/v1",
    "https://user:pw@openrouter.ai/v1",
  ])(
    "refuses private base URL %s",
    async (baseUrl) => {
      const validate = vi.fn(ok);
      expect((await saveCredential(db, "acc1", { ...input, baseUrl }, validate)).ok).toBe(false);
      expect(validate).not.toHaveBeenCalled();
    },
  );

  it.each(["anthropic", "google", "openai"] as const)("refuses any base URL for %s (only OpenAI-compatible takes one), public or private (I3)", async (provider) => {
    const validate = vi.fn(ok);
    for (const baseUrl of ["http://169.254.169.254/latest/", "https://10.0.0.5/v1", "https://localhost./v1", "https://proxy.example.com/v1"]) {
      expect(await saveCredential(db, "acc1", { ...input, provider, baseUrl }, validate)).toEqual({ ok: false, error: NO_BASE_URL });
    }
    expect(validate).not.toHaveBeenCalled();
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
    // Without one it saves, and no address is passed on.
    expect(await saveCredential(db, "acc1", { ...input, provider, baseUrl: "  " }, validate)).toEqual({ ok: true });
    expect(validate.mock.calls[0][0]).toEqual({ provider, apiKey: KEY, model: input.model, guardBaseUrl: true });
  });

  it("every check and later call on an owner's key is marked for the guarded fetch", async () => {
    const validate = vi.fn(ok);
    await saveCredential(db, "acc1", input, validate);
    expect(validate.mock.calls[0][0]).toMatchObject({ baseUrl: input.baseUrl, guardBaseUrl: true });
    expect(await loadProviderConfig(db, "acc1", "default", null)).toMatchObject({ baseUrl: input.baseUrl, guardBaseUrl: true });
  });

  it("an address stored for a provider that takes none (an older row) is never used", async () => {
    await saveCredential(db, "acc1", { ...input, provider: "anthropic", baseUrl: undefined }, ok);
    await db.update(aiCredentials).set({ baseUrl: "http://169.254.169.254/" });
    const cfg = await loadProviderConfig(db, "acc1", "default", null);
    expect(cfg).toMatchObject({ provider: "anthropic", guardBaseUrl: true });
    expect(cfg).not.toHaveProperty("baseUrl");
  });

  it("a saved key that can't be read asks for the key again instead of failing", async () => {
    await saveCredential(db, "acc1", input, ok);
    await db.update(aiCredentials).set({ keyEnc: "not-a-ciphertext" });
    const res = await saveCredential(db, "acc1", { ...input, apiKey: undefined }, ok);
    expect(res).toEqual({ ok: false, error: "HUI couldn't read the saved key. Enter your API key again." });
  });

  it.each([0, -5, 1.5, Number.NaN])("refuses monthlyTokenCap %s", async (cap) => {
    const res = await saveCredential(db, "acc1", { ...input, monthlyTokenCap: cap }, ok);
    expect(res).toEqual({ ok: false, error: "Monthly token limit must be a whole number above 0." });
  });
});

describe("summary / load / delete", () => {
  it("summary has no key material and reports tested flags", async () => {
    await saveCredential(db, "acc1", { ...input, writerModel: "x/y", monthlyTokenCap: 5000 }, ok);
    const s = await getCredentialSummary(db, "acc1");
    expect(s).toMatchObject({
      provider: "openai_compatible",
      model: "google/gemini-2.5-flash-lite",
      writerModel: "x/y",
      monthlyTokenCap: 5000,
      keyMask: "••••1234",
      tested: true,
      writerTested: false,
    });
    expect(Object.keys(s!)).not.toContain("apiKey");
    expect(Object.keys(s!)).not.toContain("keyEnc");
    expect(JSON.stringify(s)).not.toContain(KEY);
    expect(await getCredentialSummary(db, "nobody")).toBeNull();
  });

  it("writer falls back to model; default uses model", async () => {
    await saveCredential(db, "acc1", input, ok);
    expect((await loadProviderConfig(db, "acc1", "writer", null))?.model).toBe(input.model);
    await saveCredential(db, "acc1", { ...input, writerModel: "w/m" }, ok);
    expect((await loadProviderConfig(db, "acc1", "writer", null))?.model).toBe("w/m");
    expect((await loadProviderConfig(db, "acc1", "default", null))?.model).toBe(input.model);
    expect(await loadProviderConfig(db, "nobody", "default", null)).toBeNull();
  });

  it("deletes", async () => {
    await saveCredential(db, "acc1", input, ok);
    await deleteCredential(db, "acc1");
    expect(await getCredentialSummary(db, "acc1")).toBeNull();
  });
});

describe("TESTED_MODELS", () => {
  it("lists exactly the free-audit model", () => {
    expect(TESTED_MODELS).toEqual([
      { provider: "openai_compatible", model: "google/gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (via OpenRouter)" },
    ]);
  });
});

async function mkSite(accountId: string, domain: string) {
  const [s] = await db.insert(sites).values({ accountId, url: `https://${domain}`, domain }).returning();
  return s;
}
async function mkRun(siteId: string, mode: "free" | "paid", tokensUsed: number, createdAt: Date) {
  const [r] = await db
    .insert(runs)
    .values({ siteId, type: "proposal", mode, tokenBudget: 100000, tokensUsed, startedAt: createdAt })
    .returning();
  return r;
}

describe("monthlyTokensUsed", () => {
  it("counts only this account's paid runs in the current UTC month", async () => {
    const mine = await mkSite("acc1", "a.com");
    const other = await mkSite("acc2", "b.com");
    const now = new Date("2026-12-14T12:00:00Z");
    await mkRun(mine.id, "paid", 100, new Date("2026-12-01T00:00:00Z"));
    await mkRun(mine.id, "paid", 50, new Date("2026-12-14T11:00:00Z"));
    await mkRun(mine.id, "free", 999, new Date("2026-12-10T00:00:00Z"));
    await mkRun(mine.id, "paid", 777, new Date("2026-11-30T23:59:59Z"));
    await mkRun(other.id, "paid", 555, new Date("2026-12-10T00:00:00Z"));
    expect(await monthlyTokensUsed(db, "acc1", now)).toBe(150);
    expect(await monthlyTokensUsed(db, "none", now)).toBe(0);
  });
});

describe("recentKeyRuns", () => {
  it("returns this account's paid runs newest first with estimated cost", async () => {
    await saveCredential(db, "acc1", input, ok);
    const mine = await mkSite("acc1", "a.com");
    const other = await mkSite("acc2", "b.com");
    const r1 = await mkRun(mine.id, "paid", 2_000_000, new Date("2026-12-01T00:00:00Z"));
    const r2 = await mkRun(mine.id, "paid", 10, new Date("2026-12-05T00:00:00Z"));
    await mkRun(mine.id, "free", 10, new Date("2026-12-06T00:00:00Z"));
    await mkRun(other.id, "paid", 10, new Date("2026-12-07T00:00:00Z"));
    await db.insert(runSteps).values([
      { runId: r1.id, name: "a", status: "ok" as const, inputTokens: 1_000_000, outputTokens: 1_000_000 },
    ]);
    const out = await recentKeyRuns(db, "acc1", 10);
    expect(out.map((r) => r.runId)).toEqual([r2.id, r1.id]);
    expect(out[1]).toMatchObject({ siteDomain: "a.com", type: "proposal", tokensUsed: 2_000_000 });
    expect(out[1].estimatedCostUsd).toBeCloseTo(0.5, 6);
    expect(out[0].estimatedCostUsd).toBeNull(); // no step rows: cannot estimate
    expect((await recentKeyRuns(db, "acc1", 1))).toHaveLength(1);
  });

  it("lists only runs that used the key: paid audits and proposal runs, never daily checks (I5)", async () => {
    await saveCredential(db, "acc1", input, ok);
    const s = await mkSite("acc1", "a.com");
    const proposal = await mkRun(s.id, "paid", 500, new Date("2026-12-01T00:00:00Z"));
    const [audit] = await db.insert(runs).values({ siteId: s.id, type: "audit", mode: "paid", tokenBudget: 100000, tokensUsed: 900, startedAt: new Date("2026-12-02T00:00:00Z") }).returning();
    // Daily checks are stored with mode 'paid' and a 0 budget; they use no AI.
    for (let d = 3; d < 15; d++) {
      await db.insert(runs).values({ siteId: s.id, type: "daily", mode: "paid", tokenBudget: 0, tokensUsed: 0, startedAt: new Date(Date.UTC(2026, 11, d)), localDate: `2026-12-${String(d).padStart(2, "0")}` });
    }
    const out = await recentKeyRuns(db, "acc1", 10);
    expect(out.map((r) => [r.runId, r.type])).toEqual([[audit.id, "audit"], [proposal.id, "proposal"]]);
  });

  it("lists paid topics runs too: they spend on the key and count toward the monthly total", async () => {
    await saveCredential(db, "acc1", input, ok);
    const s = await mkSite("acc1", "a.com");
    const proposal = await mkRun(s.id, "paid", 500, new Date("2026-12-01T00:00:00Z"));
    const [topics] = await db.insert(runs).values({ siteId: s.id, type: "topics", mode: "paid", tokenBudget: 40000, tokensUsed: 1200, startedAt: new Date("2026-12-02T00:00:00Z") }).returning();
    const out = await recentKeyRuns(db, "acc1", 10);
    expect(out.map((r) => [r.runId, r.type])).toEqual([[topics.id, "topics"], [proposal.id, "proposal"]]);
    expect(out[0]).toMatchObject({ siteDomain: "a.com", tokensUsed: 1200 });
  });

  it("lists paid voice, article and interview runs too", async () => {
    await saveCredential(db, "acc1", input, ok);
    const s = await mkSite("acc1", "a.com");
    const at = (d: number) => new Date(Date.UTC(2026, 11, d));
    const [voice] = await db.insert(runs).values({ siteId: s.id, type: "voice", mode: "paid", tokenBudget: 1, startedAt: at(1) }).returning();
    const [article] = await db.insert(runs).values({ siteId: s.id, type: "article", mode: "paid", tokenBudget: 1, startedAt: at(2) }).returning();
    const [interview] = await db.insert(runs).values({ siteId: s.id, type: "interview", mode: "paid", tokenBudget: 1, startedAt: at(3) }).returning();
    const out = await recentKeyRuns(db, "acc1", 10);
    expect(out.map((r) => [r.runId, r.type])).toEqual([[interview.id, "interview"], [article.id, "article"], [voice.id, "voice"]]);
  });

  it("cost is null when the model price is unknown", async () => {
    await saveCredential(db, "acc1", { ...input, model: "mystery/model" }, ok);
    const s = await mkSite("acc1", "a.com");
    await mkRun(s.id, "paid", 5, new Date("2026-12-05T00:00:00Z"));
    expect((await recentKeyRuns(db, "acc1", 10))[0].estimatedCostUsd).toBeNull();
  });
});

describe("HUI's key for a paying account with no key of its own", () => {
  const HOUSE = { HUI_FREE_PROVIDER: "google", HUI_FREE_MODEL: "gemini-free", HUI_FREE_API_KEY: "AIza-house-key" };
  const stubHouse = () => Object.entries(HOUSE).forEach(([k, v]) => vi.stubEnv(k, v));
  const addPayer = async (id = "acc1") => {
    vi.stubEnv("HUI_BETA_EMAILS", "payer@example.com");
    await db.insert(user).values({ id, name: "Payer", email: "payer@example.com", emailVerified: true });
  };

  it("a paying account with no key runs on HUI's key, at HUI's monthly limit", async () => {
    stubHouse();
    await addPayer();
    expect(await loadProviderConfig(db, "acc1", "writer", null)).toEqual({ provider: "google", model: "gemini-free", apiKey: "AIza-house-key" });
    expect(await getActiveKey(db, "acc1", null)).toEqual({ source: "house", model: "gemini-free", writerModel: null, cap: DEFAULT_HOUSE_MONTHLY_TOKEN_CAP });
  });

  it("never exposes or stores HUI's key: not in the active-key view, the summary or ai_credentials", async () => {
    stubHouse();
    await addPayer();
    expect(JSON.stringify(await getActiveKey(db, "acc1", null))).not.toContain("AIza-house-key");
    expect(await getCredentialSummary(db, "acc1")).toBeNull();
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
    // Saving without a key never borrows HUI's key.
    expect(await saveCredential(db, "acc1", { ...input, apiKey: undefined }, ok)).toEqual({ ok: false, error: "Enter your API key." });
  });

  it("HUI_HOUSE_MONTHLY_TOKEN_CAP sets the limit", async () => {
    stubHouse();
    vi.stubEnv("HUI_HOUSE_MONTHLY_TOKEN_CAP", "250000");
    await addPayer();
    expect((await getActiveKey(db, "acc1", null))?.cap).toBe(250_000);
  });

  it("the owner's own key always wins", async () => {
    stubHouse();
    await addPayer();
    await saveCredential(db, "acc1", { ...input, monthlyTokenCap: 5000 }, ok);
    expect(await loadProviderConfig(db, "acc1", "default", null)).toMatchObject({ apiKey: KEY, provider: "openai_compatible" });
    expect(await getActiveKey(db, "acc1", null)).toMatchObject({ source: "own", cap: 5000 });
  });

  it("an account that doesn't pay gets no key", async () => {
    stubHouse();
    vi.stubEnv("HUI_BETA_EMAILS", "");
    await db.insert(user).values({ id: "acc1", name: "Free", email: "free@example.com", emailVerified: true });
    expect(await loadProviderConfig(db, "acc1", "default", null)).toBeNull();
    expect(await getActiveKey(db, "acc1", null)).toBeNull();
  });

  describe("an account paid only through Shopify", () => {
    const SHOP = "hui-dev-test.myshopify.com";
    /** A non-beta account with one site linked to a store whose HUI plan in Shopify is `billing`. */
    const addShopifyMerchant = async (billing: "active" | "none", linkStatus: "active" | "error" | "disconnected" = "active") => {
      vi.stubEnv("HUI_BETA_EMAILS", "");
      await db.insert(user).values({ id: "acc1", name: "Merchant", email: "merchant@example.com", emailVerified: true });
      const s = await mkSite("acc1", "hui-dev-test.example");
      await db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "active", installedAt: new Date(), accessEnc: "x", billingStatus: billing });
      await db.insert(connections).values({ siteId: s.id, platform: "shopify", status: linkStatus, shopDomain: SHOP, secretEnc: "", capabilities: [] });
    };

    it("a store on an active plan gets HUI's key exactly as a Stripe-paying account does, at HUI's monthly limit", async () => {
      stubHouse();
      vi.stubEnv("HUI_HOUSE_MONTHLY_TOKEN_CAP", "250000");
      await addShopifyMerchant("active");
      expect(await getActiveKey(db, "acc1", null)).toEqual({ source: "house", model: "gemini-free", writerModel: null, cap: 250_000 });
      expect(await loadProviderConfig(db, "acc1", "writer", null)).toEqual({ provider: "google", model: "gemini-free", apiKey: "AIza-house-key" });
    });

    it("a store still in error (token rejected, plan active) keeps HUI's key", async () => {
      stubHouse();
      await addShopifyMerchant("active", "error");
      expect((await getActiveKey(db, "acc1", null))?.source).toBe("house");
    });

    it("an account billed by Shopify with no key of its own gets the house key", async () => {
      stubHouse();
      await addShopifyMerchant("active");
      // A second, plain site of the same account runs on the same key.
      await mkSite("acc1", "other.example");
      expect(await getActiveKey(db, "acc1", null)).toMatchObject({ source: "house", model: "gemini-free", writerModel: null });
      expect(await loadProviderConfig(db, "acc1", "default", null)).toEqual({ provider: "google", model: "gemini-free", apiKey: "AIza-house-key" });
    });

    it("an account with a linked store and no plan gets no key", async () => {
      stubHouse();
      await addShopifyMerchant("none");
      expect(await getActiveKey(db, "acc1", null)).toBeNull();
      expect(await loadProviderConfig(db, "acc1", "writer", null)).toBeNull();
    });

    it("an uninstalled store's plan gives no key", async () => {
      stubHouse();
      await addShopifyMerchant("active");
      await db.update(shopifyInstallations).set({ status: "uninstalled" });
      expect(await getActiveKey(db, "acc1", null)).toBeNull();
    });

    it.each([
      ["no plan", "none", "active"],
      ["an unlinked store", "active", "disconnected"],
    ] as const)("%s gets no key", async (_label, billing, link) => {
      stubHouse();
      await addShopifyMerchant(billing, link);
      expect(await getActiveKey(db, "acc1", null)).toBeNull();
      expect(await loadProviderConfig(db, "acc1", "default", null)).toBeNull();
    });
  });

  it("without HUI's key configured, a paying account has no key", async () => {
    vi.stubEnv("HUI_FREE_PROVIDER", "");
    await addPayer();
    expect(await loadProviderConfig(db, "acc1", "default", null)).toBeNull();
    expect(await getActiveKey(db, "acc1", null)).toBeNull();
  });
});

describe("automatic models", () => {
  const anthropic = { provider: "anthropic" as const, model: "ignored", writerModel: "ignored-too", apiKey: "sk-ant-key-1234", autoModels: true };

  it("checks the key against both models, then uses the efficient one by default and the strong one for writing", async () => {
    const validate = vi.fn(ok);
    expect(await saveCredential(db, "acc1", anthropic, validate)).toEqual({ ok: true });
    expect(validate.mock.calls.map((c) => c[0]?.model)).toEqual(["claude-haiku-5-5", "claude-opus-5-5"]);
    expect(await loadProviderConfig(db, "acc1", "default", null)).toMatchObject({ model: "claude-haiku-5-5" });
    expect(await loadProviderConfig(db, "acc1", "writer", null)).toMatchObject({ model: "claude-opus-5-5" });
    expect(await getCredentialSummary(db, "acc1")).toMatchObject({ autoModels: true, model: "claude-haiku-5-5", writerModel: "claude-opus-5-5" });
    expect(await getActiveKey(db, "acc1", null)).toMatchObject({ source: "own", model: "claude-haiku-5-5", writerModel: "claude-opus-5-5" });
  });

  it("a key that can't reach the stronger model is not saved, and says which model", async () => {
    const validate = vi.fn(async (cfg?: ProviderConfig) =>
      cfg?.model === "claude-opus-5-5" ? { ok: false as const, error: "The provider doesn't know this model. Check the model name." } : { ok: true as const },
    );
    const res = await saveCredential(db, "acc1", anthropic, validate);
    expect(res).toEqual({ ok: false, error: "The provider doesn't know this model. Check the model name. (claude-opus-5-5, used for writing)" });
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
  });

  it("isn't offered for OpenAI-compatible addresses", async () => {
    expect(await saveCredential(db, "acc1", { ...input, autoModels: true }, ok)).toEqual({ ok: false, error: NO_AUTO_MODELS });
  });

  it("turning it off keeps the owner's own choice again", async () => {
    await saveCredential(db, "acc1", anthropic, ok);
    await saveCredential(db, "acc1", { provider: "anthropic", model: "claude-sonnet-5-5", writerModel: "", autoModels: false }, ok);
    expect(await getCredentialSummary(db, "acc1")).toMatchObject({ autoModels: false, model: "claude-sonnet-5-5", writerModel: null });
  });
});

describe("testCredential (Test key)", () => {
  it("tries the typed key on the provider's default model, saving nothing", async () => {
    const validate = vi.fn(ok);
    expect(await testCredential({ provider: "anthropic", apiKey: " sk-ant-typed " }, validate)).toEqual({ ok: true });
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", apiKey: "sk-ant-typed", model: "claude-haiku-5-5" }));
    expect(await db.select().from(aiCredentials)).toHaveLength(0);
  });
  it("passes the provider's refusal back", async () => {
    const validate = vi.fn(async () => ({ ok: false as const, error: "The provider rejected this API key." }));
    expect(await testCredential({ provider: "google", apiKey: "bad" }, validate)).toEqual({ ok: false, error: "The provider rejected this API key." });
  });
  it("checks the address and a model name for OpenAI-compatible, before any request", async () => {
    const validate = vi.fn(ok);
    expect((await testCredential({ provider: "openai_compatible", apiKey: "k", model: "m" }, validate)).ok).toBe(false);
    expect((await testCredential({ provider: "openai_compatible", apiKey: "k", baseUrl: "http://x.example", model: "m" }, validate)).ok).toBe(false);
    expect(await testCredential({ provider: "openai_compatible", apiKey: "k", baseUrl: "https://llm.example.com/v1" }, validate)).toEqual({ ok: false, error: "Enter the model name to test with." });
    expect(await testCredential({ provider: "anthropic", apiKey: "  " }, validate)).toEqual({ ok: false, error: "Enter your API key." });
    expect(validate).not.toHaveBeenCalled();
  });
});
