"use server";

import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { enqueueDailyRun } from "@/lib/daily/enqueue";
import { validTimeZone } from "@/lib/daily/enable-args";
import { db } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";
import { createRunNow } from "@/lib/dashboard/loop";
import { getOwnedSite } from "@/lib/dashboard/owned-site";

/**
 * Session, owner and paid-access re-check for every action. Non-owner: 404. Owner without paid
 * access: back to the (locked) tab. Paused site (over the plan's site limit): back with ?loop=paused.
 */
async function requirePaidOwner(siteId: string): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/loop`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(`/sites/${siteId}/loop`);
  if (site.pausedAt) redirect(`/sites/${siteId}/loop?loop=paused`);
}

/** Saves the daily-check schedule. Arguments are untrusted: anything invalid saves nothing and redirects to ?loop=invalid. */
export async function saveLoopSettings(siteId: string, settings: { enabled: boolean; timezone: string; dailyHour: number }): Promise<void> {
  await requirePaidOwner(siteId);
  const { enabled, timezone, dailyHour } = settings ?? {};
  const valid =
    typeof enabled === "boolean" &&
    typeof timezone === "string" &&
    timezone.length > 0 &&
    validTimeZone(timezone) &&
    typeof dailyHour === "number" &&
    Number.isInteger(dailyHour) &&
    dailyHour >= 0 &&
    dailyHour <= 23;
  if (!valid) redirect(`/sites/${siteId}/loop?loop=invalid`);
  await db.update(sites).set({ dailyEnabled: enabled, timezone, dailyHour }).where(eq(sites.id, siteId));
  redirect(`/sites/${siteId}/loop?loop=saved`);
}

/** One-off daily check for today's local date (allowed even when scheduled checks are off). At most one per local date. */
export async function runDailyNow(siteId: string): Promise<void> {
  await requirePaidOwner(siteId);
  const result = await createRunNow(db, siteId, new Date());
  // Paused between the check above and the insert (the webhook enforced the limit meanwhile).
  if (result.kind === "paused") redirect(`/sites/${siteId}/loop?loop=paused`);
  if (result.kind === "exists") {
    redirect(`/sites/${siteId}/loop?loop=${result.status === "queued" || result.status === "running" ? "running" : "exists"}`);
  }
  let handedOff = true;
  try {
    await enqueueDailyRun(db, { runId: result.runId, siteId, localDate: result.localDate }, { fresh: result.revived === true });
  } catch (err) {
    // The run stays queued with enqueued_at NULL; the dispatcher's next tick picks it up.
    handedOff = false;
    console.error("run now hand-off failed:", err instanceof Error ? err.name : "unknown error");
  }
  redirect(`/sites/${siteId}/loop?loop=${handedOff ? "started" : "queued"}`);
}
