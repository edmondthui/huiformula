/**
 * Shopify's hosted plan page for a store (Shopify App Pricing). Kept apart from the billing check
 * so pages can link to it without loading the Partner API code.
 */
import { normalizeShop } from "@/lib/connectors/shopify-oauth";

/** Shopify's hosted plan page for this store: `https://admin.shopify.com/store/:store_handle/charges/:app_handle/pricing_plans`. */
export function planSelectionUrl(shopDomain: string, appHandle: string): string {
  const store = shopDomain.toLowerCase().replace(/\.myshopify\.com$/, "");
  return `https://admin.shopify.com/store/${encodeURIComponent(store)}/charges/${encodeURIComponent(appHandle)}/pricing_plans`;
}

/**
 * Shopify's plan page for this store (`planSelectionUrl` with `SHOPIFY_APP_HANDLE`): where a store
 * chooses or changes its HUI plan. Null when the app handle is unset or the shop isn't a myshopify domain.
 */
export function shopifyPlanPageUrl(shopDomain: string): string | null {
  const handle = process.env.SHOPIFY_APP_HANDLE?.trim();
  const shop = normalizeShop(shopDomain);
  return handle && shop ? planSelectionUrl(shop, handle) : null;
}
