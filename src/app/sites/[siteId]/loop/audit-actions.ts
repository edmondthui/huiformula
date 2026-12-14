"use server";

import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { isBetaUser } from "@/lib/beta";
import { db } from "@/lib/db/client";
import { failUnstartedAudit, startPaidAudit } from "@/lib/dashboard/full-audit";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { enqueueAuditRunFromWeb } from "@/lib/free-audit/enqueue";

/** Session, owner and beta re-check. Non-owner: 404. Non-beta owner: back to the (locked) tab. */
async function requireBetaOwner(siteId: string): Promise<{ userId: string }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/loop`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!isBetaUser(user.email)) redirect(`/sites/${siteId}/loop`);
  return { userId: user.id };
}

/**
 * "Run a full audit" on the owner's key (mode `paid`). The page showed the token and cost estimate
 * before this was submitted. Refused with no key, over the monthly cap, or while an audit of the
 * site is queued or running. Started: the audit's live progress page.
 */
export async function runFullAudit(siteId: string): Promise<void> {
  const { userId } = await requireBetaOwner(siteId);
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
  redirect(`/audits/${decision.runId}`);
}
