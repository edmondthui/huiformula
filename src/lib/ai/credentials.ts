import { and, desc, eq, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { estimateCostUsd } from "@/lib/ai/prices";
import { isAllowedBaseUrl } from "@/lib/ai/base-url";
import { BASE_URL_BLOCKED, BASE_URL_PROVIDERS, getFreeTierConfig, validateCredential, type ProviderConfig, type ProviderId } from "@/lib/ai/providers";
import { defaultModel } from "@/lib/ai/model-options";
import { modelTiers } from "@/lib/ai/model-tiers";
import { isTestedModel } from "@/lib/ai/tested-models";
import { getAccountEntitlementById, getSiteEntitlementById, hasPaidAccess } from "@/lib/billing/entitlement";
import { decryptAndUpgrade, decryptSecret, encryptSecret, maskSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { aiCredentials, runSteps, runs, sites, type RunType } from "@/lib/db/schema";

export interface CredentialInput {
  provider: ProviderId;
  model: string;
  writerModel?: string;
  baseUrl?: string;
  apiKey?: string;
  monthlyTokenCap?: number | null;
  /** HUI picks the models (model-tiers.ts): `model` and `writerModel` are then ignored. */
  autoModels?: boolean;
}

export interface CredentialSummary {
  provider: ProviderId;
  model: string;
  writerModel: string | null;
  baseUrl: string | null;
  keyMask: string;
  monthlyTokenCap: number | null;
  tested: boolean;
  writerTested: boolean;
  autoModels: boolean;
}

export const NO_BASE_URL = "This provider doesn't take a base URL. Leave it empty.";
export const NO_AUTO_MODELS = "Automatic models aren't available for OpenAI-compatible providers. Choose your models instead.";
const KEY_UNREADABLE = "HUI couldn't read the saved key. Enter your API key again.";

type Validate = typeof validateCredential;

async function findRow(db: Db, accountId: string) {
  const [row] = await db.select().from(aiCredentials).where(eq(aiCredentials.accountId, accountId));
  return row ?? null;
}

/** Why HUI won't send requests to this address, or null when it will. */
function checkAddress(provider: ProviderId, baseUrl: string | undefined): string | null {
  // An address is only taken for providers that need one; for the rest HUI uses the provider's own.
  if (baseUrl && !BASE_URL_PROVIDERS.includes(provider)) return NO_BASE_URL;
  if (provider === "openai_compatible" && !baseUrl) return "A base URL is required for OpenAI-compatible providers.";
  // Whatever the provider: an address HUI will send requests to must be a public https host.
  if (baseUrl) {
    if (!/^https:\/\//i.test(baseUrl)) return "The base URL must start with https://.";
    if (!isAllowedBaseUrl(baseUrl)) return BASE_URL_BLOCKED;
  }
  return null;
}

/**
 * "Test key": one tiny request with a key that hasn't been saved, on the provider's default model
 * (or the model named for an OpenAI-compatible address). Saves nothing and never returns the key.
 */
export async function testCredential(
  input: { provider: ProviderId; apiKey: string; baseUrl?: string; model?: string },
  validate: Validate = validateCredential,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) return { ok: false, error: "Enter your API key." };
  const baseUrl = input.baseUrl?.trim() || undefined;
  const addressError = checkAddress(input.provider, baseUrl);
  if (addressError) return { ok: false, error: addressError };
  const model = defaultModel(input.provider) ?? input.model?.trim();
  if (!model) return { ok: false, error: "Enter the model name to test with." };
  return validate({ provider: input.provider, apiKey, model, ...(baseUrl ? { baseUrl } : {}), guardBaseUrl: true });
}

export async function saveCredential(
  db: Db,
  accountId: string,
  input: CredentialInput,
  validate: Validate = validateCredential,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const existing = await findRow(db, accountId);
  const tiers = input.autoModels ? modelTiers(input.provider) : null;
  if (input.autoModels && !tiers) return { ok: false, error: NO_AUTO_MODELS };
  const model = tiers ? tiers.efficient : input.model.trim();
  if (!model) return { ok: false, error: "Choose a model." };
  const baseUrl = input.baseUrl?.trim() || undefined;
  const addressError = checkAddress(input.provider, baseUrl);
  if (addressError) return { ok: false, error: addressError };
  const cap = input.monthlyTokenCap ?? null;
  if (cap !== null && (!Number.isInteger(cap) || cap <= 0)) {
    return { ok: false, error: "Monthly token limit must be a whole number above 0." };
  }
  const writerModel = tiers ? tiers.strong : input.writerModel?.trim() || null;

  let apiKey = input.apiKey?.trim();
  if (!apiKey) {
    if (!existing) return { ok: false, error: "Enter your API key." };
    // Never send the stored key to a different provider or address.
    if (existing.provider !== input.provider || (existing.baseUrl ?? null) !== (baseUrl ?? null)) {
      return { ok: false, error: "Enter your API key again when you change the provider or address." };
    }
    try {
      apiKey = decryptSecret(existing.keyEnc, SECRET_CONTEXT.aiKey(accountId));
    } catch {
      return { ok: false, error: KEY_UNREADABLE };
    }
  }

  const cfg: ProviderConfig = {
    provider: input.provider,
    apiKey,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    guardBaseUrl: true,
  };
  // The real check sends one request through `guardedAiFetch`: a host that resolves to a
  // private address is refused here, at save, and again before every later call.
  const result = await validate(cfg);
  if (!result.ok) return { ok: false, error: result.error };
  if (tiers) {
    // The key must reach the stronger model too, or writing would fail later.
    const strong = await validate({ ...cfg, model: tiers.strong });
    if (!strong.ok) return { ok: false, error: `${strong.error} (${tiers.strong}, used for writing)` };
  }

  const now = new Date();
  const values = {
    provider: input.provider,
    model,
    writerModel,
    baseUrl: baseUrl ?? null,
    keyEnc: encryptSecret(apiKey, SECRET_CONTEXT.aiKey(accountId)),
    keyLast4: apiKey.slice(-4),
    monthlyTokenCap: cap,
    autoModels: tiers !== null,
    validatedAt: now,
    updatedAt: now,
  };
  await db
    .insert(aiCredentials)
    .values({ accountId, ...values })
    .onConflictDoUpdate({ target: aiCredentials.accountId, set: values });
  return { ok: true };
}

export async function deleteCredential(db: Db, accountId: string): Promise<void> {
  await db.delete(aiCredentials).where(eq(aiCredentials.accountId, accountId));
}

export async function getCredentialSummary(db: Db, accountId: string): Promise<CredentialSummary | null> {
  const row = await findRow(db, accountId);
  if (!row) return null;
  const { model, writerModel } = ownModels(row);
  return {
    provider: row.provider,
    model,
    writerModel,
    baseUrl: row.baseUrl,
    keyMask: maskSecret(row.keyLast4.padStart(8, "x")),
    monthlyTokenCap: row.monthlyTokenCap,
    tested: isTestedModel(row.provider, model),
    writerTested: writerModel ? isTestedModel(row.provider, writerModel) : false,
    autoModels: row.autoModels,
  };
}

/**
 * HUI's own key (the free-tier config, a free Google model) as a paying account's fallback; null
 * when it is not configured. Its error text is never kept: it may name env vars or values.
 */
function houseConfig(env: Record<string, string | undefined> = process.env): ProviderConfig | null {
  try {
    return getFreeTierConfig(env);
  } catch {
    return null;
  }
}

/**
 * The owner's models. With automatic models on, the current tiers for the provider (so a later
 * change to model-tiers.ts applies without re-saving); else what the owner chose.
 */
function ownModels(row: typeof aiCredentials.$inferSelect): { model: string; writerModel: string | null } {
  const tiers = row.autoModels ? modelTiers(row.provider) : null;
  return tiers ? { model: tiers.efficient, writerModel: tiers.strong } : { model: row.model, writerModel: row.writerModel };
}

/** Default monthly token limit per account on HUI's key; `HUI_HOUSE_MONTHLY_TOKEN_CAP` overrides it. */
export const DEFAULT_HOUSE_MONTHLY_TOKEN_CAP = 1_000_000;

export function houseMonthlyTokenCap(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.HUI_HOUSE_MONTHLY_TOKEN_CAP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_HOUSE_MONTHLY_TOKEN_CAP;
}

/**
 * A paying account with no key of its own runs on HUI's key, when one is configured: any paid
 * access (Stripe, a plan billed by Shopify, or the beta list; the monthly cap is the same). For
 * work on a site, the site's own access: a development store's test charge opens HUI's key for that
 * store's site only. `siteId` null: the account itself, for pages about no one site.
 */
async function usesHouseKey(db: Db, accountId: string, siteId: string | null): Promise<boolean> {
  if (!houseConfig()) return false;
  return hasPaidAccess(siteId === null ? await getAccountEntitlementById(db, accountId) : await getSiteEntitlementById(db, accountId, siteId));
}

/**
 * The key an account's AI work runs on: its own (`own`), else HUI's for a paying account
 * (`house`), else null. `cap` is the monthly token limit the work is checked against: the owner's
 * own limit (null: none) or HUI's per-account limit.
 */
export interface ActiveKey {
  source: "own" | "house";
  model: string;
  writerModel: string | null;
  cap: number | null;
}

/** The key work on `siteId` runs on; null `siteId` only for a page about no one site (see `usesHouseKey`). */
export async function getActiveKey(db: Db, accountId: string, siteId: string | null): Promise<ActiveKey | null> {
  const row = await findRow(db, accountId);
  if (row) {
    const { model, writerModel } = ownModels(row);
    return { source: "own", model, writerModel, cap: row.monthlyTokenCap };
  }
  if (!(await usesHouseKey(db, accountId, siteId))) return null;
  const house = houseConfig();
  return house ? { source: "house", model: house.model, writerModel: null, cap: houseMonthlyTokenCap() } : null;
}

/**
 * The provider config for an account's AI work: its own key, else HUI's key for a paying account
 * (see `getActiveKey`; `siteId` is the site the work is for), else null. Throws when a stored key can't be decrypted.
 */
export async function loadProviderConfig(
  db: Db,
  accountId: string,
  purpose: "default" | "writer",
  siteId: string | null,
): Promise<ProviderConfig | null> {
  const row = await findRow(db, accountId);
  if (!row) return (await usesHouseKey(db, accountId, siteId)) ? houseConfig() : null;
  const models = ownModels(row);
  const { plain: apiKey, upgraded } = decryptAndUpgrade(row.keyEnc, SECRET_CONTEXT.aiKey(accountId));
  if (upgraded) {
    // Lazy re-encryption (legacy v1 or an old key): only if the row still holds what was read.
    await db
      .update(aiCredentials)
      .set({ keyEnc: upgraded })
      .where(and(eq(aiCredentials.accountId, accountId), eq(aiCredentials.keyEnc, row.keyEnc)));
  }
  return {
    provider: row.provider,
    apiKey,
    model: purpose === "writer" ? (models.writerModel ?? models.model) : models.model,
    // A stored address is used only for a provider that takes one (older rows may hold others).
    ...(row.baseUrl && BASE_URL_PROVIDERS.includes(row.provider) ? { baseUrl: row.baseUrl } : {}),
    guardBaseUrl: true,
  };
}

/**
 * Tokens used on the owner's key (mode 'paid') in the current UTC month. `runs` has no created_at,
 * so the month is taken from started_at (tokens are only spent once a run has started).
 */
export async function monthlyTokensUsed(db: Db, accountId: string, now: Date): Promise<number> {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${runs.tokensUsed}), 0)::int` })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .where(
      and(eq(sites.accountId, accountId), eq(runs.mode, "paid"), gte(runs.startedAt, start), lt(runs.startedAt, end)),
    );
  return row?.total ?? 0;
}

/**
 * Tokens committed on the owner's key this month: `monthlyTokensUsed` plus the unspent budget
 * (token_budget - tokens_used) of the account's queued or running paid runs, which may still
 * spend it (a queued run has no started_at, so monthlyTokensUsed counts it as 0). Cap checks use
 * this so runs started back to back cannot together pass the cap. `excludeRunId`: the run doing
 * the check, whose own remaining budget the caller adds (or estimates) itself.
 */
export async function monthlyTokensCommitted(db: Db, accountId: string, now: Date, opts: { excludeRunId?: string } = {}): Promise<number> {
  const [used, [inFlight]] = await Promise.all([
    monthlyTokensUsed(db, accountId, now),
    db
      .select({ total: sql<number>`coalesce(sum(greatest(${runs.tokenBudget} - ${runs.tokensUsed}, 0)), 0)::int` })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .where(
        and(
          eq(sites.accountId, accountId),
          eq(runs.mode, "paid"),
          inArray(runs.status, ["queued", "running"]),
          opts.excludeRunId ? ne(runs.id, opts.excludeRunId) : undefined,
        ),
      ),
  ]);
  return used + (inFlight?.total ?? 0);
}

export interface KeyRun {
  runId: string;
  /** When the run started (`runs` has no created_at). */
  createdAt: Date;
  siteDomain: string;
  type: RunType;
  tokensUsed: number;
  /** Estimated against the credential's model; null when the price or step data is unknown. */
  estimatedCostUsd: number | null;
}

/** Run types that use the owner's key (the same runs `monthlyTokensUsed` counts). */
const KEY_RUN_TYPES: RunType[] = ["audit", "proposal", "topics", "voice", "article", "interview"];

/** The last runs that used the owner's key (paid audits, proposals, topic suggestions, voice, article and interview runs), newest first. */
export async function recentKeyRuns(db: Db, accountId: string, limit: number): Promise<KeyRun[]> {
  const rows = await db
    .select({
      runId: runs.id,
      startedAt: runs.startedAt,
      siteDomain: sites.domain,
      type: runs.type,
      tokensUsed: runs.tokensUsed,
    })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    // Daily checks are stored with mode 'paid' too but use no AI: only KEY_RUN_TYPES spend on the key.
    .where(and(eq(sites.accountId, accountId), eq(runs.mode, "paid"), inArray(runs.type, KEY_RUN_TYPES), isNotNull(runs.startedAt)))
    .orderBy(desc(runs.startedAt))
    .limit(limit);
  if (rows.length === 0) return [];

  const cred = await findRow(db, accountId);
  const sums = await db
    .select({
      runId: runSteps.runId,
      input: sql<number>`coalesce(sum(${runSteps.inputTokens}), 0)::int`,
      output: sql<number>`coalesce(sum(${runSteps.outputTokens}), 0)::int`,
    })
    .from(runSteps)
    .where(inArray(runSteps.runId, rows.map((r) => r.runId)))
    .groupBy(runSteps.runId);
  const byRun = new Map(sums.map((s) => [s.runId, s]));

  return rows.map(({ startedAt, ...r }) => {
    const s = byRun.get(r.runId);
    return {
      ...r,
      createdAt: startedAt as Date,
      estimatedCostUsd: cred && s ? estimateCostUsd(cred.model, s.input, s.output) : null,
    };
  });
}
