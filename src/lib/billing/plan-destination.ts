/**
 * Where a "choose a plan" link leads an account (spec D10), worked out on the server and handed
 * to the page as a plain path. It only picks a link: the picker and the billing actions check the
 * account's route again. Client components import the labels and the type from `./plan-links`.
 */
import { cookies } from "next/headers";
import { linkOptions } from "@/lib/connectors/shopify-installation";
import { storeFromPass } from "@/lib/connectors/shopify-link";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import type { Db } from "@/lib/db/client";
import type { PlanDestination } from "./plan-links";
import { planRoute } from "./plan-route";

export { PLAN_LINK_LABEL, type PlanDestination } from "./plan-links";

/**
 * On the Shopify route (`planRoute`): HUI's picker. Else, with a store pass (`passShop`) for an
 * installed store no site is linked to: the page that links it. Else the public pricing page.
 */
export async function planDestination(db: Db, accountId: string, opts: { passShop?: string | null } = {}): Promise<PlanDestination> {
  if ((await planRoute(db, accountId)).via === "shopify") return { route: "shopify", href: "/dashboard/billing/plan" };
  if (opts.passShop) {
    const store = await linkOptions(db, accountId, opts.passShop);
    if (store && !store.linkedSiteId && !store.takenByAnotherAccount) return { route: "shopify", href: SHOPIFY_LINK_PATH };
  }
  return { route: "stripe", href: "/pricing" };
}

/** `planDestination` for the signed-in account, with the store this browser's pass names, if any. Request-time data. */
export async function signedInPlanDestination(db: Db, accountId: string): Promise<PlanDestination> {
  const pass = await storeFromPass(db, accountId, (await cookies()).get(SHOPIFY_PASS_COOKIE)?.value);
  return planDestination(db, accountId, { passShop: pass?.store.shopDomain ?? null });
}
