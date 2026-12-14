import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteCredential,
  getCredentialSummary,
  loadProviderConfig,
  monthlyTokensUsed,
  recentKeyRuns,
  saveCredential,
} from "@/lib/ai/credentials";
import type { ProviderConfig } from "@/lib/ai/providers";
import { TESTED_MODELS } from "@/lib/ai/tested-models";
import type { Db } from "@/lib/db/client";
import { aiCredentials, runSteps, runs, sites } from "@/lib/db/schema";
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
    const cfg = await loadProviderConfig(db, "acc1", "default");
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
    expect((await loadProviderConfig(db, "acc1", "default"))?.apiKey).toBe(KEY);
  });

  it.each(["https://localhost/v1", "https://127.0.0.1/v1", "https://10.0.0.5/v1", "https://[::1]/v1", "https://box.local/v1", "https://db.internal/v1"])(
    "refuses private base URL %s",
    async (baseUrl) => {
      const validate = vi.fn(ok);
      expect((await saveCredential(db, "acc1", { ...input, baseUrl }, validate)).ok).toBe(false);
      expect(validate).not.toHaveBeenCalled();
    },
  );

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
    expect((await loadProviderConfig(db, "acc1", "writer"))?.model).toBe(input.model);
    await saveCredential(db, "acc1", { ...input, writerModel: "w/m" }, ok);
    expect((await loadProviderConfig(db, "acc1", "writer"))?.model).toBe("w/m");
    expect((await loadProviderConfig(db, "acc1", "default"))?.model).toBe(input.model);
    expect(await loadProviderConfig(db, "nobody", "default")).toBeNull();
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

  it("cost is null when the model price is unknown", async () => {
    await saveCredential(db, "acc1", { ...input, model: "mystery/model" }, ok);
    const s = await mkSite("acc1", "a.com");
    await mkRun(s.id, "paid", 5, new Date("2026-12-05T00:00:00Z"));
    expect((await recentKeyRuns(db, "acc1", 10))[0].estimatedCostUsd).toBeNull();
  });
});
