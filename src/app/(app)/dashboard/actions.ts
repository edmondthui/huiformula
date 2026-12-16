"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";
import { addSite as addSiteForAccount } from "@/lib/dashboard/add-site";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

/**
 * "Add a site": runs the first audit on HUI's key. The session, entitlement and verified email
 * are re-checked here (the form is not trusted). Started/queued go to the live progress page;
 * a denial goes back to the dashboard with ?add=<reason> (plus the plan's limit for site_limit,
 * and the submitted url for confirm_extra_site so the confirmation can resubmit it).
 * `confirmExtraSite=1` is the Agency owner accepting the extra-site charge.
 */
export async function addSite(formData: FormData): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
  const raw = formData.get("url");
  const rawUrl = typeof raw === "string" ? raw : "";
  const decision = await addSiteForAccount({
    db,
    user,
    rawUrl,
    now: new Date(),
    dailyTokenCap: getDailyTokenCap(),
    enqueue: enqueueAuditRunFromWeb,
    confirmExtraSite: formData.get("confirmExtraSite") === "1",
    syncExtraSites: (accountId) => syncAgencyExtraSites(db, accountId, { stripe: getStripe() }),
  });
  if (decision.kind === "denied") {
    const params = new URLSearchParams({ add: decision.reason });
    if (decision.reason === "site_limit") params.set("limit", String(decision.limit));
    else if (decision.siteId) params.set("site", decision.siteId);
    if (decision.reason === "confirm_extra_site") params.set("url", rawUrl);
    redirect(`/dashboard?${params.toString()}`);
  }
  // Only a Shopify-linked add has no first audit; this form never makes one.
  if (decision.kind === "added") redirect(`/sites/${decision.siteId}`);
  redirect(`/audits/${decision.runId}`);
}
