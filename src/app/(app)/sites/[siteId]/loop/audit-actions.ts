"use server";

import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { failUnstartedAudit, startPaidAudit } from "@/lib/dashboard/full-audit";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { enqueueAuditRunFromWeb } from "@/lib/free-audit/enqueue";

/**
 * Session, owner and paid-access re-check. Non-owner: 404. Owner without paid access: back to the
 * (locked) tab. Paused site (over the plan's site limit): back with ?loop=paused, like Run now.
 */
async function requirePaidOwner(siteId: string): Promise<{ userId: string }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/loop`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(`/sites/${siteId}/loop`);
  if (site.pausedAt) redirect(`/sites/${siteId}/loop?loop=paused`);
  return { userId: user.id };
}

/**
 * "Run a full audit" on the owner's key (mode `paid`). The page showed the token and cost estimate
 * before this was submitted. Refused with no key, over the monthly cap, or while an audit of the
 * site is queued or running. Started: the audit's live progress page.
 */
export async function runFullAudit(siteId: string): Promise<void> {
  const { userId } = await requirePaidOwner(siteId);
  const decision = await startPaidAudit(db, { siteId, accountId: userId, now: new Date() });
  if (decision.kind !== "started") redirect(`/sites/${siteId}/loop?audit=${decision.kind}`);
  let handedOff = true;
  try {
    await enqueueAuditRunFromWeb(decision.runId);
  } catch (err) {
    handedOff = false;
    console.error("full audit hand-off failed:", err instanceof Error ? err.name : "unknown error");
  }
  if (!handedOff) {
    await failUnstartedAudit(db, decision.runId, new Date());
    redirect(`/sites/${siteId}/loop?audit=not_started`);
  }
  redirect(`/sites/${siteId}/audits/${decision.runId}`);
}
