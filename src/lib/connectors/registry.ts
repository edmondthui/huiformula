/** Picks the connector for a site: its active WordPress connection, else the manual connector. */
import { eq } from "drizzle-orm";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { canonicalizeLink, isSameSite } from "@/lib/crawl/url";
import { decryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections } from "@/lib/db/schema";
import { SITE_WIDE } from "@/lib/queue/types";
import { markConnectionError } from "./connections";
import { manualConnector } from "./manual";
import type { Connector } from "./types";
import { wordpressConnector } from "./wordpress";
import { CONNECTOR_USER_AGENT } from "./wp-client";

const PAGE_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_PAGE_CHARS = 5_000_000;

/**
 * Loads a live page for the manual connector: same-site redirects followed by hand (each hop
 * through `fetch`), null for 404/410, and a throw for anything else that isn't a page.
 */
export function livePageFetcher(fetch: FetchLike = safeFetch): (url: string) => Promise<string | null> {
  return async (url) => {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
        headers: { "User-Agent": CONNECTOR_USER_AGENT, Accept: "text/html,application/xhtml+xml,*/*;q=0.5" },
      });
      if (res.status >= 300 && res.status < 400) {
        const next = canonicalizeLink(res.headers.get("location") ?? "", current);
        if (next === null || !isSameSite(next, url)) throw new Error("redirected off-site");
        current = next;
        continue;
      }
      if (res.status === 404 || res.status === 410) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > MAX_PAGE_CHARS) throw new Error("page too large");
      return text;
    }
    throw new Error("too many redirects");
  };
}

export async function connectorForSite(db: Db, siteId: string, fetch: FetchLike = safeFetch): Promise<Connector> {
  const manual = () => manualConnector(livePageFetcher(fetch));
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row || row.platform !== "wordpress" || row.status !== "active") return manual();
  let password: string;
  try {
    password = decryptSecret(row.secretEnc);
  } catch {
    await markConnectionError(db, siteId, "HUI couldn't read the saved WordPress password. Connect WordPress again.");
    return manual();
  }
  return wordpressConnector(
    {
      wpUrl: row.wpUrl,
      wpUser: row.wpUser,
      password,
      seoPlugin: row.seoPlugin,
      pluginVersion: row.pluginVersion,
      // Site-wide types are only ever in `capabilities` for a user who can manage options.
      canManageOptions: row.capabilities.some((type) => SITE_WIDE.includes(type)),
      capabilities: row.capabilities,
    },
    fetch,
  );
}
