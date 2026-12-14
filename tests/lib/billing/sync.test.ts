import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { billingCustomers, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import agencyAnnual from "../../fixtures/stripe/subscription-agency-annual.json";
import proMonthly from "../../fixtures/stripe/subscription-pro-monthly.json";

const enforceSiteLimit = vi.hoisted(() => vi.fn(async () => ({ paused: [] as string[], resumed: [] as string[] })));
vi.mock("@/lib/billing/site-limit", () => ({ enforceSiteLimit }));

import { applySubscription, handleStripeEvent, mirrorFromSubscription, UnknownPriceError } from "@/lib/billing/sync";

type Sub = Stripe.Subscription;
const sub = (base: unknown, patch: Record<string, unknown> = {}): Sub => ({ ...structuredClone(base as object), ...patch }) as unknown as Sub;
const ev = (id: string, type: string, object: unknown): Stripe.Event =>
  ({ id, object: "event", type, data: { object } }) as unknown as Stripe.Event;

let db: Db;
let remote: Map<string, Sub>;
let sendEmail: ReturnType<typeof vi.fn>;
let retrieveSubscription: ReturnType<typeof vi.fn>;
let retrieveCharge: ReturnType<typeof vi.fn>;
const now = new Date("2026-12-13T10:00:00Z");
const deps = () => ({ retrieveSubscription, retrieveCharge, sendEmail, now } as never);
const mirror = async (id: string) => (await db.select().from(subscriptions).where(eq(subscriptions.id, id)))[0];

beforeEach(async () => {
  db = await createTestDb();
  process.env.BETTER_AUTH_URL = "https://huiformula.com";
  delete process.env.EMAIL_REPLY_TO;
  remote = new Map();
  sendEmail = vi.fn(async () => {});
  retrieveSubscription = vi.fn(async (id: string) => {
    const s = remote.get(id);
    if (!s) throw new Error(`no such subscription ${id}`);
    return s;
  });
  retrieveCharge = vi.fn(async (id: string) => ({ id, object: "charge", customer: "cus_agency" }));
  enforceSiteLimit.mockClear();
  await db.insert(user).values([
    { id: "acct_a", name: "A", email: "owner-a@example.com" },
    { id: "acct_p", name: "P", email: "owner-p@example.com" },
  ]);
});

describe("mirrorFromSubscription", () => {
  it("Agency annual with 3 extra sites", () => {
    expect(mirrorFromSubscription(sub(agencyAnnual))).toEqual({
      id: "sub_agency",
      status: "active",
      plan: "agency",
      interval: "year",
      extraSites: 3,
      currentPeriodEnd: new Date(1798761600 * 1000),
      cancelAtPeriodEnd: false,
    });
  });

  it("finds the base item even when the extra-site item comes first", () => {
    const s = sub(agencyAnnual);
    s.items.data.reverse();
    expect(mirrorFromSubscription(s)).toMatchObject({ plan: "agency", interval: "year", extraSites: 3 });
  });

  it("no extra-site item means 0", () => {
    expect(mirrorFromSubscription(sub(proMonthly))).toMatchObject({ plan: "pro", interval: "month", extraSites: 0 });
  });

  it("a scheduled cancellation (cancel_at, as the Portal sets it) counts as cancel at period end", () => {
    expect(mirrorFromSubscription(sub(proMonthly, { cancel_at_period_end: false, cancel_at: 1798761600 })).cancelAtPeriodEnd).toBe(true);
    expect(mirrorFromSubscription(sub(proMonthly, { cancel_at_period_end: true, cancel_at: null })).cancelAtPeriodEnd).toBe(true);
    expect(mirrorFromSubscription(sub(proMonthly, { cancel_at_period_end: false, cancel_at: null })).cancelAtPeriodEnd).toBe(false);
  });

  it("throws UnknownPriceError when no item maps to a plan", () => {
    const s = sub(proMonthly);
    s.items.data[0].price.lookup_key = "something_else";
    expect(() => mirrorFromSubscription(s)).toThrow(UnknownPriceError);
  });
});

describe("applySubscription", () => {
  it("resolves the account through billing_customers and calls enforceSiteLimit", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_agency" });
    expect(await applySubscription(db, sub(agencyAnnual))).toEqual({ accountId: "acct_a" });
    expect(await mirror("sub_agency")).toMatchObject({ accountId: "acct_a", plan: "agency", extraSites: 3, status: "active" });
    expect(enforceSiteLimit).toHaveBeenCalledWith(expect.anything(), "acct_a");
  });

  it("falls back to metadata.accountId and links the customer", async () => {
    expect(await applySubscription(db, sub(agencyAnnual, { metadata: { accountId: "acct_a" } }))).toEqual({ accountId: "acct_a" });
    const [bc] = await db.select().from(billingCustomers);
    expect(bc).toMatchObject({ accountId: "acct_a", stripeCustomerId: "cus_agency" });
  });

  it("returns null when no account resolves", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await applySubscription(db, sub(agencyAnnual))).toBeNull();
    expect(await db.select().from(subscriptions)).toHaveLength(0);
    expect(enforceSiteLimit).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("handleStripeEvent", () => {
  beforeEach(async () => {
    await db.insert(billingCustomers).values([
      { accountId: "acct_a", stripeCustomerId: "cus_agency" },
      { accountId: "acct_p", stripeCustomerId: "cus_pro" },
    ]);
  });

  it("re-fetches the subscription: payload says active, Stripe says canceled -> canceled", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "canceled" }));
    await handleStripeEvent(db, ev("evt_1", "customer.subscription.updated", sub(proMonthly, { status: "active" })), deps());
    expect(retrieveSubscription).toHaveBeenCalledWith("sub_pro");
    expect((await mirror("sub_pro")).status).toBe("canceled");
  });

  it("the same event id twice is a no-op the second time", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "active" }));
    const e = ev("evt_dup", "customer.subscription.updated", sub(proMonthly));
    await handleStripeEvent(db, e, deps());
    remote.set("sub_pro", sub(proMonthly, { status: "canceled" }));
    await handleStripeEvent(db, e, deps());
    expect(await db.select().from(stripeEvents)).toEqual([expect.objectContaining({ id: "evt_dup", type: "customer.subscription.updated" })]);
    expect((await mirror("sub_pro")).status).toBe("active");
    expect(retrieveSubscription).toHaveBeenCalledTimes(1);
  });

  it("out of order: subscription.updated before checkout.session.completed still ends equal to Stripe", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await db.delete(billingCustomers);
    remote.set("sub_agency", sub(agencyAnnual));
    await handleStripeEvent(db, ev("evt_upd", "customer.subscription.updated", sub(agencyAnnual)), deps());
    expect(await mirror("sub_agency")).toBeUndefined();
    const session = { id: "cs_1", object: "checkout.session", mode: "subscription", client_reference_id: "acct_a", customer: "cus_agency", subscription: "sub_agency" };
    await handleStripeEvent(db, ev("evt_co", "checkout.session.completed", session), deps());
    expect(await mirror("sub_agency")).toMatchObject({ accountId: "acct_a", plan: "agency", interval: "year", extraSites: 3, status: "active" });
    expect((await db.select().from(billingCustomers))[0]).toMatchObject({ accountId: "acct_a", stripeCustomerId: "cus_agency" });
    warn.mockRestore();
  });

  it("customer unknown but metadata.accountId set -> billing_customers row created", async () => {
    await db.delete(billingCustomers);
    const s = sub(agencyAnnual, { metadata: { accountId: "acct_a" } });
    remote.set("sub_agency", s);
    await handleStripeEvent(db, ev("evt_c", "customer.subscription.created", s), deps());
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_a", stripeCustomerId: "cus_agency" })]);
    expect((await mirror("sub_agency")).accountId).toBe("acct_a");
  });

  it("subscription.deleted re-fetches and mirrors canceled", async () => {
    remote.set("sub_pro", sub(proMonthly));
    await handleStripeEvent(db, ev("evt_a", "customer.subscription.created", sub(proMonthly)), deps());
    remote.set("sub_pro", sub(proMonthly, { status: "canceled" }));
    await handleStripeEvent(db, ev("evt_b", "customer.subscription.deleted", sub(proMonthly)), deps());
    expect((await mirror("sub_pro")).status).toBe("canceled");
  });

  const invoice = (id: string) => ({ id, object: "invoice", customer: "cus_pro", parent: { type: "subscription_details", subscription_details: { subscription: "sub_pro" } } });

  it("payment failure emails the owner once per streak; invoice.paid resets the streak", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    await handleStripeEvent(db, ev("evt_f1", "invoice.payment_failed", invoice("in_1")), deps());
    await handleStripeEvent(db, ev("evt_f2", "invoice.payment_failed", invoice("in_1")), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const msg = sendEmail.mock.calls[0][0];
    expect(msg.to).toBe("owner-p@example.com");
    expect(msg.subject).toBe("Your HUI payment didn't go through");
    expect(msg.html).toContain("https://huiformula.com/dashboard/billing");
    expect((await mirror("sub_pro")).status).toBe("past_due");
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toEqual(now);

    remote.set("sub_pro", sub(proMonthly, { status: "active" }));
    await handleStripeEvent(db, ev("evt_p", "invoice.paid", invoice("in_1")), deps());
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toBeNull();
    expect((await mirror("sub_pro")).status).toBe("active");

    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    await handleStripeEvent(db, ev("evt_f3", "invoice.payment_failed", invoice("in_2")), deps());
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("a failed send releases the claim so the next failure emails again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    sendEmail.mockRejectedValueOnce(new Error("resend down"));
    await handleStripeEvent(db, ev("evt_f1", "invoice.payment_failed", invoice("in_1")), deps());
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toBeNull();
    await handleStripeEvent(db, ev("evt_f2", "invoice.payment_failed", invoice("in_1")), deps());
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toEqual(now);
    warn.mockRestore();
  });

  it("no email when the transaction rolls back, and the event row rolls back too", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    enforceSiteLimit.mockRejectedValueOnce(new Error("boom"));
    await expect(handleStripeEvent(db, ev("evt_f1", "invoice.payment_failed", invoice("in_1")), deps())).rejects.toThrow("boom");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await db.select().from(stripeEvents)).toHaveLength(0);
    expect(await mirror("sub_pro")).toBeUndefined();
    // Stripe retries the same event id; it is handled this time.
    await handleStripeEvent(db, ev("evt_f1", "invoice.payment_failed", invoice("in_1")), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("an unknown price fails the event (500 -> Stripe retries) without recording it", async () => {
    const s = sub(proMonthly);
    s.items.data[0].price.lookup_key = "nope";
    remote.set("sub_pro", s);
    await expect(handleStripeEvent(db, ev("evt_x", "customer.subscription.updated", s), deps())).rejects.toBeInstanceOf(UnknownPriceError);
    expect(await db.select().from(stripeEvents)).toHaveLength(0);
  });

  it("charge.refunded alerts the admin with the charge id and account; no subscription change", async () => {
    await handleStripeEvent(db, ev("evt_r", "charge.refunded", { id: "ch_1", object: "charge", customer: "cus_pro" }), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const msg = sendEmail.mock.calls[0][0];
    expect(msg.to).toBe("hello@huiformula.com");
    expect(msg.subject).toContain("charge.refunded");
    expect(msg.html).toContain("ch_1");
    expect(msg.html).toContain("acct_p");
    expect(await db.select().from(subscriptions)).toHaveLength(0);
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it("charge.dispute.created resolves the account through the charge; alerts EMAIL_REPLY_TO", async () => {
    process.env.EMAIL_REPLY_TO = "ops@example.com";
    await handleStripeEvent(db, ev("evt_d", "charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_9" }), deps());
    expect(retrieveCharge).toHaveBeenCalledWith("ch_9");
    const msg = sendEmail.mock.calls[0][0];
    expect(msg.to).toBe("ops@example.com");
    expect(msg.html).toContain("ch_9");
    expect(msg.html).toContain("acct_a");
  });

  it("radar.early_fraud_warning.created alerts the admin", async () => {
    await handleStripeEvent(db, ev("evt_w", "radar.early_fraud_warning.created", { id: "issfr_1", object: "radar.early_fraud_warning", charge: "ch_7" }), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].html).toContain("ch_7");
  });

  it("ignores other event types but records them", async () => {
    await handleStripeEvent(db, ev("evt_o", "customer.created", { id: "cus_x" }), deps());
    expect(await db.select().from(stripeEvents)).toHaveLength(1);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
