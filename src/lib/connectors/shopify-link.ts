/**
 * The Shopify link page's rules, shared by the page and its action: which store this browser may
 * link (from its store pass, never from a form or the URL) and the fixed copy the page shows.
 */
import { and, eq, ne } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { connections, sites } from "@/lib/db/schema";
import { linkOptions, type LinkOptions } from "./shopify-installation";
import { openStorePass } from "./shopify-oauth";

/** Shown for no store pass, an expired one, or one issued before the store's current installation. */
export const NO_STORE_PASS_MESSAGE = "Open HUI from Apps in your Shopify admin to connect your store.";
export const CHOOSE_SITE_MESSAGE = "Choose the site for this store.";

/** `?problem=` from the callback; fixed copy keyed by the flag, never text from the URL. */
export const LINK_PROBLEM_COPY = {
  expired: "That took too long. Open HUI from Apps in your Shopify admin to try again.",
  failed: "Shopify didn't finish connecting HUI. Open HUI from Apps in your Shopify admin to try again.",
} as const;

export function linkProblem(flag: unknown): string | null {
  return flag === "expired" || flag === "failed" ? LINK_PROBLEM_COPY[flag] : null;
}

/**
 * The store the pass in `cookie` lets this account link, re-checked against the installation:
 * the pass opens, is unexpired, and was issued for the store's current installation (a pass from
 * before an uninstall and reinstall is refused). Null when there is no such store.
 */
export async function storeFromPass(db: Db, accountId: string, cookie: string | undefined): Promise<LinkOptions | null> {
  const pass = openStorePass(cookie);
  if (!pass) return null;
  const options = await linkOptions(db, accountId, pass.shop);
  if (!options || options.store.installedAt.getTime() !== pass.installedAt) return null;
  return options;
}

/** The account's sites linked to a Shopify store (working or broken, not disconnected). */
export async function shopifyLinkedSiteIds(db: Db, accountId: string): Promise<string[]> {
  const rows = await db
    .select({ id: sites.id })
    .from(sites)
    .innerJoin(connections, eq(connections.siteId, sites.id))
    .where(and(eq(sites.accountId, accountId), eq(connections.platform, "shopify"), ne(connections.status, "disconnected")));
  return rows.map((r) => r.id);
}
