/**
 * Which key an audit runs on. `free` and `beta` use HUI's own key (free-tier config); `paid` uses
 * only the site owner's key (`ai_credentials`, purpose "default") and never falls back to HUI's.
 * Paid audits never touch platform_spend_daily or free-audit claims.
 */
import type { LanguageModel } from "ai";
import { eq } from "drizzle-orm";
import { loadProviderConfig, monthlyTokensCommitted } from "@/lib/ai/credentials";
import { getFreeTierConfig, getModel, type ProviderConfig } from "@/lib/ai/providers";
import { fixedErrorRecorder, type StepRecorder } from "@/lib/ai/run-ai-step";
import type { Db } from "@/lib/db/client";
import { aiCredentials, sites, type RunMode } from "@/lib/db/schema";
import { BETA_SAMPLE_SIZE, estimateAuditTokens } from "./estimate";
import { NO_KEY_AUDIT_MESSAGE, OVER_CAP_RUN_MESSAGE } from "./paid-copy";

/** A paid audit's run with no usable owner key fails with this, and the action refuses with it. */
export { NO_KEY_AUDIT_MESSAGE, OVER_CAP_RUN_MESSAGE };
export const MISCONFIGURED_MESSAGE = "Audit service misconfigured";
/** Ruling P7: one attempt of every step on the beta sample. */
export const PAID_AUDIT_TOKEN_BUDGET = estimateAuditTokens(BETA_SAMPLE_SIZE);

export type AuditProvider = { ok: true; cfg: ProviderConfig; model: LanguageModel } | { ok: false; message: string };

/**
 * free/beta: HUI's own key. paid: only the owner's key, and the monthly cap is checked again here
 * (before any crawl or AI work): this month's usage, plus other in-flight paid runs' unspent
 * budgets, plus this run's own unspent budget, must not pass the cap.
 */
export async function resolveAuditProvider(
  db: Db,
  run: { id: string; siteId: string; mode: string; tokenBudget: number; tokensUsed: number },
  now: Date = new Date(),
): Promise<AuditProvider> {
  if (run.mode === "paid") {
    const [site] = await db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, run.siteId));
    if (!site) return { ok: false, message: MISCONFIGURED_MESSAGE };
    let cfg: ProviderConfig | null;
    try {
      cfg = await loadProviderConfig(db, site.accountId, "default");
    } catch {
      cfg = null; // a key that can't be decrypted is no usable key; its error text is never kept
    }
    if (!cfg) return { ok: false, message: NO_KEY_AUDIT_MESSAGE };
    const [cred] = await db.select({ cap: aiCredentials.monthlyTokenCap }).from(aiCredentials).where(eq(aiCredentials.accountId, site.accountId));
    if (cred?.cap != null) {
      const committed = await monthlyTokensCommitted(db, site.accountId, now, { excludeRunId: run.id });
      if (committed + Math.max(run.tokenBudget - run.tokensUsed, 0) > cred.cap) return { ok: false, message: OVER_CAP_RUN_MESSAGE };
    }
    try {
      return { ok: true, cfg, model: getModel(cfg) };
    } catch {
      return { ok: false, message: NO_KEY_AUDIT_MESSAGE };
    }
  }
  if (run.mode === "free" || run.mode === "beta") {
    try {
      const cfg = getFreeTierConfig();
      return { ok: true, cfg, model: getModel(cfg) };
    } catch {
      // Never surface the error text: it may name env vars or values.
      return { ok: false, message: MISCONFIGURED_MESSAGE };
    }
  }
  return { ok: false, message: MISCONFIGURED_MESSAGE };
}

/** Runs on the owner's key store fixed step error labels only; free/beta keep the sanitized text. */
export function auditStepRecorder(base: StepRecorder, mode: RunMode): StepRecorder {
  return mode === "paid" ? fixedErrorRecorder(base) : base;
}
