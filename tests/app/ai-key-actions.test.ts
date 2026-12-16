import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, shopifyInstallations, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  validate: null as null | ((cfg: unknown) => Promise<{ ok: true } | { ok: false; error: string }>),
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/ai/providers", async (orig) => ({
  ...(await orig<typeof import("@/lib/ai/providers")>()),
  validateCredential: (cfg: unknown) => state.validate!(cfg),
}));

import { removeAiKey, saveAiKey } from "@/app/(app)/account/ai/actions";

let db: Db;
const rows = () => db.select().from(aiCredentials);
function form(o: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
}
const good = { provider: "anthropic", model: "claude-sonnet-4-5", apiKey: "sk-ant-secret-1234" };
const idle = {};

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  state.validate = async () => ({ ok: true });
});

describe("saveAiKey", () => {
  it("sends signed-out visitors to sign-in", async () => {
    state.user = null;
    await expect(saveAiKey(idle, form(good))).rejects.toThrow("REDIRECT:/sign-in?next=%2Faccount%2Fai");
    expect(await rows()).toHaveLength(0);
  });
  it("sends non-beta users back to the locked page and saves nothing", async () => {
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(saveAiKey(idle, form(good))).rejects.toThrow("REDIRECT:/account/ai");
    expect(await rows()).toHaveLength(0);
  });
  it("rejects an unknown provider with ?ai=invalid", async () => {
    await expect(saveAiKey(idle, form({ ...good, provider: "mystery" }))).rejects.toThrow("REDIRECT:/account/ai?ai=invalid");
    expect(await rows()).toHaveLength(0);
  });
  it("rejects a non-numeric token cap with ?ai=invalid", async () => {
    await expect(saveAiKey(idle, form({ ...good, monthlyTokenCap: "abc" }))).rejects.toThrow("?ai=invalid");
    expect(await rows()).toHaveLength(0);
  });
  it.each([
    ["model", { model: "m".repeat(201) }],
    ["writerModel", { writerModel: "m".repeat(201) }],
    ["baseUrl", { baseUrl: "https://example.com/" + "a".repeat(290) }],
    ["apiKey", { apiKey: "k".repeat(501) }],
    ["token cap above 1e9", { monthlyTokenCap: "1000000001" }],
    ["token cap beyond int4", { monthlyTokenCap: "99999999999" }],
  ])("rejects an oversized %s with ?ai=invalid and saves nothing", async (_n, over) => {
    await expect(saveAiKey(idle, form({ ...good, ...over }))).rejects.toThrow("REDIRECT:/account/ai?ai=invalid");
    expect(await rows()).toHaveLength(0);
  });
  it("accepts values exactly at the limits", async () => {
    await expect(saveAiKey(idle, form({ ...good, model: "m".repeat(200), apiKey: "k".repeat(500), monthlyTokenCap: "1000000000" }))).rejects.toThrow("?ai=saved");
  });
  it("returns the sanitized validator error as state, not in the URL, and saves nothing", async () => {
    state.validate = async () => ({ ok: false, error: "401 bad key [redacted]" });
    await expect(saveAiKey(idle, form(good))).resolves.toEqual({ error: "401 bad key [redacted]" });
    expect(await rows()).toHaveLength(0);
  });
  it("saves a valid key and redirects to ?ai=saved", async () => {
    await expect(saveAiKey(idle, form({ ...good, monthlyTokenCap: "50000", writerModel: "claude-opus-4-5" }))).rejects.toThrow("REDIRECT:/account/ai?ai=saved");
    const [r] = await rows();
    expect(r).toMatchObject({ accountId: "acct", provider: "anthropic", model: "claude-sonnet-4-5", writerModel: "claude-opus-4-5", monthlyTokenCap: 50000, keyLast4: "1234" });
  });
});

describe("removeAiKey", () => {
  it("rejects signed-out and non-beta", async () => {
    state.user = null;
    await expect(removeAiKey()).rejects.toThrow("REDIRECT:/sign-in");
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(removeAiKey()).rejects.toThrow("REDIRECT:/account/ai");
  });
  it("deletes only the caller's key", async () => {
    await expect(saveAiKey(idle, form(good))).rejects.toThrow("saved");
    state.user = { id: "acct2", email: "beta@example.com", emailVerified: true };
    await expect(removeAiKey()).rejects.toThrow("REDIRECT:/account/ai?ai=removed");
    expect(await rows()).toHaveLength(1);
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    await expect(removeAiKey()).rejects.toThrow("?ai=removed");
    expect(await rows()).toHaveLength(0);
  });
});

describe("AI key for an account paid only through Shopify", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  async function shopifySite(billingStatus: "active" | "none", connection: "active" | "disconnected" = "active") {
    await db.insert(user).values({ id: "acct", name: "M", email: "merchant@example.com", emailVerified: true });
    const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.com/", domain: "hui-dev-test.com" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: SHOP, shopGid: "gid://shopify/Shop/1", appId: "fake", status: "active", installedAt: new Date(), billingStatus });
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: connection, shopDomain: SHOP, secretEnc: "", capabilities: [] });
  }
  beforeEach(() => {
    // No Stripe plan and not on the beta list.
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
  });

  it("a Shopify-only account with a paid store can save its AI key", async () => {
    await shopifySite("active");
    await expect(saveAiKey(idle, form(good))).rejects.toThrow("REDIRECT:/account/ai?ai=saved");
    expect(await rows()).toHaveLength(1);
    await expect(removeAiKey()).rejects.toThrow("REDIRECT:/account/ai?ai=removed");
    expect(await rows()).toHaveLength(0);
  });

  it("a Shopify-only account whose store has no plan cannot", async () => {
    await shopifySite("none");
    await expect(saveAiKey(idle, form(good))).rejects.toThrow(/^REDIRECT:\/account\/ai$/);
    expect(await rows()).toHaveLength(0);
  });

  it("a paid store whose link was cut no longer counts", async () => {
    await shopifySite("active", "disconnected");
    await expect(saveAiKey(idle, form(good))).rejects.toThrow(/^REDIRECT:\/account\/ai$/);
    expect(await rows()).toHaveLength(0);
  });
});
