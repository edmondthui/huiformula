import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { getOwnedSite } from "./owned-site";

/**
 * Resolves the signed-in user and the owned site for a tab. Signed-out: redirect to sign-in and back to `path`.
 * Malformed id, missing site or another account's site: 404. Call only inside <Suspense> (reads the session).
 */
export async function requireSiteContext(siteId: string, path: string) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(path)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  return { user, site };
}
