import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { user } from "@/lib/db/schema";

/** True when `email` is in HUI_BETA_EMAILS (comma-separated, case/whitespace-insensitive). Separate from HUI_GSC_BETA_EMAILS. */
export function isBetaUser(email: string): boolean {
  const target = email.trim().toLowerCase();
  if (!target) return false;
  return (process.env.HUI_BETA_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .some((e) => e !== "" && e === target);
}

/** Whether the account (Better Auth user id) is on the beta list. Requires a verified email; unknown or unverified accounts are not. */
export async function isAccountBeta(db: Db, accountId: string): Promise<boolean> {
  const [row] = await db.select({ email: user.email, verified: user.emailVerified }).from(user).where(eq(user.id, accountId));
  return row?.verified === true && isBetaUser(row.email);
}
