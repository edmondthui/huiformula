"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { addBetaSite } from "@/lib/dashboard/add-site";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

/**
 * Beta "Add a site": runs the first audit on HUI's key. The session, beta list and verified email
 * are re-checked here (the form is not trusted). Started/queued go to the live progress page;
 * a denial goes back to the dashboard with ?add=<reason>.
 */
export async function addSite(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
  const raw = formData.get("url");
  const decision = await addBetaSite({
    db,
    user,
    rawUrl: typeof raw === "string" ? raw : "",
    now: new Date(),
    dailyTokenCap: getDailyTokenCap(),
    enqueue: enqueueAuditRunFromWeb,
  });
  if (decision.kind === "denied") {
    const site = decision.siteId ? `&site=${encodeURIComponent(decision.siteId)}` : "";
    redirect(`/dashboard?add=${decision.reason}${site}`);
  }
  redirect(`/audits/${decision.runId}`);
}
