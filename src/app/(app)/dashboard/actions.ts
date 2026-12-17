"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { syncAgencyExtraSites } from "@/lib/billing/site-limit";
import { getStripe } from "@/lib/billing/stripe";
import { addSite as addSiteForAccount, type AddSiteNotice } from "@/lib/dashboard/add-site";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";

export interface AddSiteState {
  notice?: AddSiteNotice;
}

/**
 * useActionState action for "Add a site": runs the first audit on HUI's key. The session,
 * entitlement and verified email are re-checked here (the form is not trusted). Started/queued
 * open the audit inside the new site's workspace (sidebar stays); a denial comes back as state so
 * the form shows why next to the field (plus the plan's limit and who bills it for site_limit, and the submitted
 * url for confirm_extra_site so the confirmation can resubmit it).
 * `confirmExtraSite=1` is the Agency owner accepting the extra-site charge.
 */
export async function addSite(_prev: AddSiteState, formData: FormData): Promise<AddSiteState> {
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
    if (decision.reason === "site_limit") return { notice: { reason: "site_limit", limit: decision.limit, billedBy: decision.billedBy } };
    if (decision.reason === "confirm_extra_site") return { notice: { reason: "confirm_extra_site", url: rawUrl } };
    return { notice: { reason: decision.reason, siteId: decision.siteId } };
  }
  // The sidebar's site list lives in the shared app layout: refresh it so the new site shows.
  revalidatePath("/", "layout");
  // Only a Shopify-linked add has no first audit; this form never makes one.
  if (decision.kind === "added") redirect(`/sites/${decision.siteId}`);
  redirect(`/sites/${decision.siteId}/audits/${decision.runId}`);
}
