import { normalizeShop, shopifyApp, verifyWebhookHmac } from "@/lib/connectors/shopify-oauth";
import { handleShopifyWebhook } from "@/lib/connectors/shopify-webhooks";
import { db } from "@/lib/db/client";
import { errName } from "@/lib/err-name";

const DELIVERY_ID = /^[A-Za-z0-9._:-]{1,255}$/;
const TOPIC = /^[a-z0-9_]+(\/[a-z0-9_]+)+$/;
const MAX_TOPIC = 100;

/** `X-Shopify-Triggered-At` as a date; null when missing or unreadable (never a reason to refuse). */
function triggeredAt(header: string | null): Date | null {
  if (!header) return null;
  const ms = Date.parse(header);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * POST /api/shopify/webhooks: Shopify's signed deliveries (uninstall, plan changes, privacy
 * topics). The signature over the raw body is checked before anything else (401 on failure);
 * then the delivery id, topic and shop headers (400 when missing or malformed). A handler error
 * returns 500 so Shopify retries. No session: the signature is the only authority.
 *
 * The body is never parsed, stored or logged; logs carry an error's name, the topic and the shop.
 */
export async function POST(req: Request): Promise<Response> {
  const app = shopifyApp();
  if (!app) {
    console.error("shopify webhook: not configured");
    return Response.json({ error: "not_configured" }, { status: 500 });
  }

  // The signature covers the bytes as sent: never decoded first.
  const body = new Uint8Array(await req.arrayBuffer());
  if (!verifyWebhookHmac(body, req.headers.get("x-shopify-hmac-sha256"), app.clientSecret)) {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }

  const id = req.headers.get("x-shopify-webhook-id")?.trim() ?? "";
  const topic = req.headers.get("x-shopify-topic")?.trim() ?? "";
  const shop = normalizeShop(req.headers.get("x-shopify-shop-domain"));
  if (!DELIVERY_ID.test(id) || topic.length > MAX_TOPIC || !TOPIC.test(topic) || !shop) {
    return Response.json({ error: "invalid_delivery" }, { status: 400 });
  }

  try {
    await handleShopifyWebhook(db, { id, topic, shop, triggeredAt: triggeredAt(req.headers.get("x-shopify-triggered-at")) });
  } catch (err) {
    console.error(`shopify webhook: ${topic} ${shop} failed: ${errName(err)}`);
    return Response.json({ error: "handler_failed" }, { status: 500 });
  }
  return Response.json({ received: true });
}
