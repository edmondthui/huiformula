import { and, eq } from "drizzle-orm";
import { decryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { gscConnections, sites } from "@/lib/db/schema";
import { refreshAccessToken, type GscFetch } from "./client";
import { GSC_SITES_URL, gscClient } from "./oauth";

/**
 * The verified Search Console properties Google lists for this site's connection, fetched fresh
 * with a short-lived access token that never leaves the server. Null when the site is not owned
 * by `accountId` or has no active connection. Throws on a Google/token failure (callers show fixed copy).
 */
export async function listVerifiedProperties(
  db: Db,
  siteId: string,
  accountId: string,
  fetchImpl: GscFetch = fetch,
): Promise<string[] | null> {
  const [conn] = await db
    .select({ refreshTokenEnc: gscConnections.refreshTokenEnc, status: gscConnections.status })
    .from(gscConnections)
    .innerJoin(sites, eq(sites.id, gscConnections.siteId))
    .where(and(eq(gscConnections.siteId, siteId), eq(sites.accountId, accountId)));
  const client = gscClient();
  if (!conn || conn.status !== "active" || !client) return null;

  const accessToken = await refreshAccessToken({ refreshToken: decryptSecret(conn.refreshTokenEnc, SECRET_CONTEXT.gscRefreshToken(siteId)), ...client, fetchImpl });
  const res = await fetchImpl(GSC_SITES_URL, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Search Console site list failed: HTTP ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { siteEntry?: { siteUrl?: unknown; permissionLevel?: unknown }[] };
  return (body.siteEntry ?? []).flatMap((e) =>
    typeof e.siteUrl === "string" && e.permissionLevel !== "siteUnverifiedUser" ? [e.siteUrl] : [],
  );
}
