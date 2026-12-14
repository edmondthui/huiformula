import Stripe from "stripe";

let client: Stripe | undefined;

/** Lazy singleton. The key is read on first use so importing never requires it. */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Billing is not configured");
  client ??= new Stripe(key, { apiVersion: "2026-11-18.endive" });
  return client;
}

const TTL_MS = 10 * 60 * 1000;
let cache: { at: number; ids: Record<string, string> } | undefined;

/** Active Price ids by lookup key (one list call, cached in memory for 10 minutes). */
export async function getPriceIdsByLookupKey(keys: string[]): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < TTL_MS && keys.every((k) => k in cache!.ids)) {
    return Object.fromEntries(keys.map((k) => [k, cache!.ids[k]]));
  }
  const list = await getStripe().prices.list({ lookup_keys: keys, active: true, limit: 100 });
  const ids: Record<string, string> = { ...(cache && Date.now() - cache.at < TTL_MS ? cache.ids : {}) };
  for (const p of list.data) if (p.lookup_key) ids[p.lookup_key] = p.id;
  cache = { at: cache && Date.now() - cache.at < TTL_MS ? cache.at : Date.now(), ids };
  return Object.fromEntries(keys.filter((k) => k in ids).map((k) => [k, ids[k]]));
}
