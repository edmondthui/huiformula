import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims } from "@/lib/db/schema";

/**
 * Releases the free-audit claim of a run (R17): the run failed or found no evidence, so the
 * site and account may request a free audit again. Idempotent; paid runs have no claim.
 * Call it in the same transaction as the run status change. The row is kept, so the per-IP
 * daily limit still counts it.
 */
export async function releaseFreeAuditClaim(db: Db, runId: string, now: Date): Promise<void> {
  await db
    .update(freeAuditClaims)
    .set({ releasedAt: now })
    .where(and(eq(freeAuditClaims.runId, runId), isNull(freeAuditClaims.releasedAt)));
}
