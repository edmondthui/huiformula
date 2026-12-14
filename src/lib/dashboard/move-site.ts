import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { gscConnections, sites, user } from "@/lib/db/schema";

type Reader = Pick<Db, "select">;

export type MovePlan = { siteId: string; domain: string; fromId: string; from: string; toId: string; to: string };

/** Resolves who owns the site and who the target account is. Throws on an unknown site or account. */
export async function planMoveSite(db: Reader, siteId: string, toEmail: string): Promise<MovePlan> {
  const [site] = await db.select({ id: sites.id, domain: sites.domain, accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) throw new Error(`No site with id ${siteId}.`);
  const email = toEmail.trim().toLowerCase();
  const [target] = await db.select({ id: user.id, email: user.email }).from(user).where(sql`lower(${user.email}) = ${email}`).limit(1);
  if (!target) throw new Error(`No account with email ${email}.`);
  const [owner] = await db.select({ email: user.email }).from(user).where(eq(user.id, site.accountId)).limit(1);
  return { siteId: site.id, domain: site.domain, fromId: site.accountId, from: owner?.email ?? "(unknown)", toId: target.id, to: target.email };
}

/**
 * Moves a site, and its Search Console connection, to another account in one transaction. Only ownership rows move
 * (sites, gsc_connections); free_audit_claims keeps recording who claimed the free audit. Moving to the current
 * owner writes nothing and returns moved: false.
 */
export async function moveSite(db: Db, siteId: string, toEmail: string): Promise<{ moved: boolean; from: string; to: string }> {
  return db.transaction(async (tx) => {
    const plan = await planMoveSite(tx, siteId, toEmail);
    if (plan.fromId === plan.toId) return { moved: false, from: plan.from, to: plan.to };
    const updated = await tx
      .update(sites)
      .set({ accountId: plan.toId })
      .where(and(eq(sites.id, siteId), eq(sites.accountId, plan.fromId)))
      .returning({ id: sites.id });
    // The owner changed between plan and update: throw so the transaction rolls back and gsc_connections cannot move alone.
    if (updated.length === 0) throw new Error(`Site ${siteId} changed owner during the move; nothing was changed.`);
    await tx.update(gscConnections).set({ accountId: plan.toId }).where(eq(gscConnections.siteId, siteId));
    return { moved: true, from: plan.from, to: plan.to };
  });
}
