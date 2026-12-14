import type { Db } from "@/lib/db/client";

/**
 * Pauses the newest sites over the account's plan limit and resumes paused sites that fit again.
 * Placeholder until Task 6 implements it. The webhook mirror calls it inside its transaction after
 * every subscription change (a transaction is passed as `db`).
 */
export async function enforceSiteLimit(db: Db, accountId: string): Promise<{ paused: string[]; resumed: string[] }> {
  void db;
  void accountId;
  return { paused: [], resumed: [] };
}
