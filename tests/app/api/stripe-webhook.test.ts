import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

const handleStripeEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/billing/sync", async (orig) => ({ ...(await orig<typeof import("@/lib/billing/sync")>()), handleStripeEvent }));
vi.mock("@/lib/db/client", () => ({ db: { fake: "db" } }));

import { POST } from "@/app/api/stripe/webhook/route";
import { getStripe } from "@/lib/billing/stripe";

const SECRET = "whsec_test_secret";
const payload = JSON.stringify({ id: "evt_1", object: "event", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
const post = (body: string, sig?: string) =>
  POST(new Request("http://x/api/stripe/webhook", { method: "POST", body, headers: sig ? { "stripe-signature": sig } : {} }));

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_SECRET_KEY = "rk_test_dummy";
  handleStripeEvent.mockReset();
  handleStripeEvent.mockResolvedValue(undefined);
});

describe("POST /api/stripe/webhook", () => {
  it("bad signature -> 400, handler not called", async () => {
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_wrong" });
    expect((await post(payload, sig)).status).toBe(400);
    expect(handleStripeEvent).not.toHaveBeenCalled();
  });

  it("missing signature -> 400", async () => {
    expect((await post(payload)).status).toBe(400);
    expect(handleStripeEvent).not.toHaveBeenCalled();
  });

  it("tampered body -> 400", async () => {
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    expect((await post(payload.replace("sub_1", "sub_2"), sig)).status).toBe(400);
  });

  it("valid signature -> 200 and the handler is called once with the event", async () => {
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    const res = await post(payload, sig);
    expect(res.status).toBe(200);
    expect(handleStripeEvent).toHaveBeenCalledTimes(1);
    const [db, event, deps] = handleStripeEvent.mock.calls[0] as unknown as [unknown, Stripe.Event, { now: Date; retrieveSubscription: unknown; sendEmail: unknown }];
    expect(db).toEqual({ fake: "db" });
    expect(event.id).toBe("evt_1");
    expect(deps.now).toBeInstanceOf(Date);
    expect(typeof deps.retrieveSubscription).toBe("function");
    expect(typeof deps.sendEmail).toBe("function");
  });

  it("the handler's Stripe reads are bounded: 5 s timeout, no network retries", async () => {
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    await post(payload, sig);
    const deps = (handleStripeEvent.mock.calls[0] as unknown as [unknown, unknown, { retrieveSubscription(id: string): Promise<unknown>; retrieveCharge(id: string): Promise<unknown> }])[2];
    const sub = vi.spyOn(getStripe().subscriptions, "retrieve").mockResolvedValue({ id: "sub_1" } as never);
    const charge = vi.spyOn(getStripe().charges, "retrieve").mockResolvedValue({ id: "ch_1" } as never);
    await deps.retrieveSubscription("sub_1");
    await deps.retrieveCharge("ch_1");
    expect(sub).toHaveBeenCalledWith("sub_1", { expand: ["items.data.price.product"] }, { timeout: 5_000, maxNetworkRetries: 0 });
    expect(charge).toHaveBeenCalledWith("ch_1", {}, { timeout: 5_000, maxNetworkRetries: 0 });
    sub.mockRestore();
    charge.mockRestore();
  });

  it("a Stripe timeout inside the handler -> 500 (Stripe redelivers), logged by error name only", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    handleStripeEvent.mockRejectedValueOnce(Object.assign(new Error("Request aborted due to timeout being reached (5000ms)"), { name: "StripeConnectionError" }));
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    expect((await post(payload, sig)).status).toBe(500);
    const logged = err.mock.calls.flat().join(" ");
    expect(logged).toContain("StripeConnectionError");
    expect(logged).not.toContain("5000ms");
    err.mockRestore();
  });

  it("handler error -> 500 so Stripe retries", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    handleStripeEvent.mockRejectedValueOnce(new Error("db down"));
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    expect((await post(payload, sig)).status).toBe(500);
    err.mockRestore();
  });

  it("no webhook secret configured -> 500, nothing handled", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    expect((await post(payload, sig)).status).toBe(500);
    expect(handleStripeEvent).not.toHaveBeenCalled();
    err.mockRestore();
  });
});
