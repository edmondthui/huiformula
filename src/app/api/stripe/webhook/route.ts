import type Stripe from "stripe";
import { getStripe } from "@/lib/billing/stripe";
import { handleStripeEvent } from "@/lib/billing/sync";
import { db } from "@/lib/db/client";
import { sendEmail } from "@/lib/email/send";

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

/**
 * POST /api/stripe/webhook: Stripe's signed event delivery. The signature is checked against the
 * raw body (400 on failure). A handler error returns 500 so Stripe retries; the event row rolls
 * back with it. Duplicates are answered 200 by `handleStripeEvent` without re-handling.
 */
export async function POST(req: Request): Promise<Response> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  let stripe: Stripe;
  try {
    if (!secret) throw new Error("Billing is not configured");
    stripe = getStripe();
  } catch (err) {
    console.error(`stripe webhook: not configured (${errName(err)})`);
    return Response.json({ error: "not_configured" }, { status: 500 });
  }

  const body = await req.text();
  const signature = req.headers.get("stripe-signature");
  if (!signature) return Response.json({ error: "invalid_signature" }, { status: 400 });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret);
  } catch {
    return Response.json({ error: "invalid_signature" }, { status: 400 });
  }

  try {
    await handleStripeEvent(db, event, {
      retrieveSubscription: (id) => stripe.subscriptions.retrieve(id),
      retrieveCharge: (id) => stripe.charges.retrieve(id),
      sendEmail,
      now: new Date(),
    });
  } catch (err) {
    console.error(`stripe webhook: ${event.type} ${event.id} failed: ${errName(err)}`);
    return Response.json({ error: "handler_failed" }, { status: 500 });
  }
  return Response.json({ received: true });
}
