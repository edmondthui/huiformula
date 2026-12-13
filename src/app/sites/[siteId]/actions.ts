"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { gscConnections } from "@/lib/db/schema";
import { listVerifiedProperties } from "@/lib/gsc/properties";

/** Saves the chosen Search Console property. Re-checks ownership and accepts only a property Google lists right now. */
export async function selectGscProperty(formData: FormData): Promise<void> {
  const siteId = String(formData.get("siteId") ?? "");
  const property = String(formData.get("property") ?? "");
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}`)}`);

  let allowed: string[] | null = null;
  try {
    allowed = /^[0-9a-f-]{36}$/i.test(siteId) ? await listVerifiedProperties(db, siteId, user.id) : null;
  } catch {
    redirect(`/sites/${siteId}?gsc=error`);
  }
  if (allowed === null) notFound();
  if (!allowed.includes(property)) redirect(`/sites/${siteId}?gsc=error`);

  await db
    .update(gscConnections)
    .set({ property })
    .where(
      and(
        eq(gscConnections.siteId, siteId),
        eq(gscConnections.accountId, user.id),
        eq(gscConnections.status, "active"),
      ),
    );
  redirect(`/sites/${siteId}?gsc=connected`);
}
