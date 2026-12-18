/**
 * Where a "choose a plan" link leads an account (spec D10), worked out on the server and handed
 * to the page as a plain path. It only picks a link: the picker and the billing actions check the
 * account's route again. Client components import the labels, the paths and the type from `./plan-links`.
 */
import { cookies } from "next/headers";
import { storeFromPass } from "@/lib/connectors/shopify-link";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import type { Db } from "@/lib/db/client";
import { currentAccessSubscription } from "./entitlement";
import { PLAN_PICKER_PATH, PRICING_PATH, type PlanDestination } from "./plan-links";
import { planRoute } from "./plan-route";

export { PLAN_LINK_LABEL, type PlanDestination } from "./plan-links";

/** On the Shopify route (`planRoute`): HUI's picker. Else the public pricing page. A store pass plays no part. */
export async function planDestination(db: Db, accountId: string): Promise<PlanDestination> {
  return (await planRoute(db, accountId)).via === "shopify" ? { route: "shopify", href: PLAN_PICKER_PATH } : { route: "stripe", href: PRICING_PATH };
}

/**
 * Ruling R15, for an account on the Stripe route: true when this browser's store pass names an
 * installed store no site is linked to and the account has no live Stripe subscription. It came from
 * Shopify, so it links that store (`SHOPIFY_LINK_PATH`) before choosing a plan; Stripe is never
 * asked. The pass grants nothing: the link page checks it again. Request-time data.
 */
export async function linkStoreFirst(db: Db, accountId: string): Promise<boolean> {
  const pass = await storeFromPass(db, accountId, (await cookies()).get(SHOPIFY_PASS_COOKIE)?.value);
  if (!pass || pass.linkedSiteId || pass.takenByAnotherAccount) return false;
  return (await currentAccessSubscription(db, accountId)) === null;
}

/** `planDestination` for the signed-in account, with the store this browser's pass names, if any. Request-time data. */
export async function signedInPlanDestination(db: Db, accountId: string): Promise<PlanDestination> {
  const destination = await planDestination(db, accountId);
  if (destination.route === "stripe" && (await linkStoreFirst(db, accountId))) return { route: "shopify", href: SHOPIFY_LINK_PATH };
  return destination;
}
