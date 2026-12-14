import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { billingCustomers, sites, stripeEvents, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { fakeStripeSubscription } from "../../helpers/fake-stripe";
import agencyAnnual from "../../fixtures/stripe/subscription-agency-annual.json";
import proMonthly from "../../fixtures/stripe/subscription-pro-monthly.json";

const enforceSiteLimit = vi.hoisted(() => vi.fn(async () => ({ paused: [] as string[], resumed: [] as string[] })));
// enforceSiteLimit is stubbed; syncAgencyExtraSites stays real (the post-commit sync runs against the fake Stripe).
vi.mock("@/lib/billing/site-limit", async (orig) => ({ ...(await orig<typeof import("@/lib/billing/site-limit")>()), enforceSiteLimit }));
const stripeState = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => stripeState.client }));

import { IN_LOCK_STRIPE_OPTIONS } from "@/lib/billing/checkout";
import { applySubscription, handleStripeEvent, mirrorFromSubscription, OperatorAlertNotSentError, stripeEventDeps, UnknownPriceError } from "@/lib/billing/sync";

type Sub = Stripe.Subscription;
const sub = (base: unknown, patch: Record<string, unknown> = {}): Sub => ({ ...structuredClone(base as object), ...patch }) as unknown as Sub;
const ev = (id: string, type: string, object: unknown, created = Math.floor(Date.parse("2026-12-13T09:59:00Z") / 1000)): Stripe.Event =>
  ({ id, object: "event", type, created, data: { object } }) as unknown as Stripe.Event;

let db: Db;
let remote: Map<string, Sub>;
let sendEmail: ReturnType<typeof vi.fn>;
let retrieveSubscription: ReturnType<typeof vi.fn>;
let retrieveCharge: ReturnType<typeof vi.fn>;
const now = new Date("2026-12-13T10:00:00Z");
let syncExtraSites: ReturnType<typeof vi.fn>;
let sleep: ReturnType<typeof vi.fn>;
const deps = () => ({ retrieveSubscription, retrieveCharge, sendEmail, now, syncExtraSites, sleep } as never);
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
  syncExtraSites = vi.fn(async () => {});
  sleep = vi.fn(async () => {});
  stripeState.client = null;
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
      cancelAt: null,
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

  it("mirrors cancel_at as a date (it can differ from the period end)", () => {
    expect(mirrorFromSubscription(sub(proMonthly, { cancel_at: 1790000000 })).cancelAt).toEqual(new Date(1790000000 * 1000));
    expect(mirrorFromSubscription(sub(proMonthly, { cancel_at: null })).cancelAt).toBeNull();
  });

  it("a subscription on an old price whose lookup key moved to a new price maps through its product and interval", () => {
    const s = sub(agencyAnnual);
    for (const item of s.items.data) {
      const key = item.price.lookup_key!;
      (item.price as unknown as Record<string, unknown>).lookup_key = null;
      (item.price as unknown as Record<string, unknown>).recurring = { interval: "year" };
      (item.price as unknown as Record<string, unknown>).product = { id: "prod_x", object: "product", metadata: { hui_product: key.startsWith("hui_agency_extra_site") ? "agency_extra_site" : "agency" } };
    }
    expect(mirrorFromSubscription(s)).toMatchObject({ plan: "agency", interval: "year", extraSites: 3 });
  });

  it("an old price with neither a HUI product nor a lookup key is still unknown", () => {
    const s = sub(proMonthly);
    Object.assign(s.items.data[0].price, { lookup_key: null, recurring: { interval: "month" }, product: { id: "prod_other", metadata: {} } });
    expect(() => mirrorFromSubscription(s)).toThrow(UnknownPriceError);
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

  it("writes cancel_at to the mirror", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_p", stripeCustomerId: "cus_pro" });
    await applySubscription(db, sub(proMonthly, { cancel_at: 1790000000 }));
    expect((await mirror("sub_pro")).cancelAt).toEqual(new Date(1790000000 * 1000));
    await applySubscription(db, sub(proMonthly, { cancel_at: null }));
    expect((await mirror("sub_pro")).cancelAt).toBeNull();
  });

  it("falls back to metadata.accountId and links the customer", async () => {
    expect(await applySubscription(db, sub(agencyAnnual, { metadata: { accountId: "acct_a" } }))).toEqual({ accountId: "acct_a" });
    const [bc] = await db.select().from(billingCustomers);
    expect(bc).toMatchObject({ accountId: "acct_a", stripeCustomerId: "cus_agency" });
  });

  it("metadata fallback onto an account already linked to another customer: no second link, no mirror, conflict reported", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_original" });
    const onConflict = vi.fn();
    expect(await applySubscription(db, sub(agencyAnnual, { metadata: { accountId: "acct_a" } }), now, onConflict)).toBeNull();
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_a", stripeCustomerId: "cus_original" })]);
    expect(await db.select().from(subscriptions)).toHaveLength(0);
    expect(enforceSiteLimit).not.toHaveBeenCalled();
    expect(onConflict).toHaveBeenCalledWith({ kind: "account_has_other_customer", subscriptionId: "sub_agency", accountIds: ["acct_a"] });
    warn.mockRestore();
  });

  it("customer linked to one account, metadata naming another: mirrors to the customer's account and reports it", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_agency" });
    const onConflict = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await applySubscription(db, sub(agencyAnnual, { metadata: { accountId: "acct_p" } }), now, onConflict)).toEqual({ accountId: "acct_a" });
    expect(onConflict).toHaveBeenCalledWith({ kind: "metadata_account_differs", subscriptionId: "sub_agency", accountIds: ["acct_a", "acct_p"] });
    warn.mockRestore();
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

  it("pending_update_applied (an upgrade paid after a decline) re-fetches and mirrors the new plan", async () => {
    const agency = sub(proMonthly);
    agency.items.data[0].price.lookup_key = "hui_agency_monthly";
    remote.set("sub_pro", agency);
    await handleStripeEvent(db, ev("evt_pu", "customer.subscription.pending_update_applied", sub(proMonthly)), deps());
    expect((await mirror("sub_pro")).plan).toBe("agency");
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

  const updateInvoice = (id: string, patch: Record<string, unknown> = {}) => ({ ...invoice(id), billing_reason: "subscription_update", ...patch });

  it("a declined plan change (subscription_update invoice) sends no payment-failed email and sets no claim; a later renewal failure still emails", async () => {
    // The pending update leaves the subscription active on its old plan.
    remote.set("sub_pro", sub(proMonthly, { status: "active", pending_update: { expires_at: 1 }, latest_invoice: "in_up" }));
    await handleStripeEvent(db, ev("evt_u1", "invoice.payment_failed", updateInvoice("in_up")), deps());
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toBeNull();

    // The pending update expires (its invoice is voided; no invoice.paid ever comes).
    remote.set("sub_pro", sub(proMonthly, { status: "active", pending_update: null }));
    await handleStripeEvent(db, ev("evt_exp", "customer.subscription.pending_update_expired", sub(proMonthly)), deps());

    // The renewal fails later in the same period.
    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    await handleStripeEvent(db, ev("evt_r1", "invoice.payment_failed", { ...invoice("in_renew"), billing_reason: "subscription_cycle" }), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].subject).toBe("Your HUI payment didn't go through");
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toEqual(now);
  });

  it("the pending update's invoice counts as a plan change even without its billing reason", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "active", pending_update: { expires_at: 1 }, latest_invoice: { id: "in_up" } }));
    await handleStripeEvent(db, ev("evt_u1", "invoice.payment_failed", invoice("in_up")), deps());
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await mirror("sub_pro")).paymentFailedNotifiedAt).toBeNull();
  });

  it("a mid-period charge that left the subscription past_due (extra sites charged now) still emails", async () => {
    remote.set("sub_pro", sub(proMonthly, { status: "past_due" }));
    await handleStripeEvent(db, ev("evt_u1", "invoice.payment_failed", updateInvoice("in_up")), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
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

describe("handleStripeEvent: Agency extra-site sync after commit", () => {
  const addSites = (n: number) =>
    db.insert(sites).values(Array.from({ length: n }, (_, i) => ({ accountId: "acct_p", url: `https://s${i}.com`, domain: `s${i}.com` })));
  /** The Pro customer's subscription, now on Agency annual with no extra-site item yet. */
  const agencyNoExtra = () => {
    const s = sub(proMonthly, { status: "active" });
    s.items.data[0].price.lookup_key = "hui_agency_annual";
    return s;
  };

  beforeEach(async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_p", stripeCustomerId: "cus_pro" });
  });

  it("an upgrade to Agency sets the extra-site quantity right away (no wait for the nightly sweep)", async () => {
    await addSites(13);
    const fake = fakeStripeSubscription("sub_pro", "hui_agency_annual");
    stripeState.client = fake.stripe;
    remote.set("sub_pro", agencyNoExtra());
    await handleStripeEvent(db, ev("evt_up", "customer.subscription.updated", agencyNoExtra()), { retrieveSubscription, retrieveCharge, sendEmail, now } as never);
    expect(fake.api.subscriptionItems.create).toHaveBeenCalledWith(
      expect.objectContaining({ subscription: "sub_pro", price: "price_hui_agency_extra_site_annual", quantity: 3 }),
      IN_LOCK_STRIPE_OPTIONS,
    );
    expect(fake.extraSites()).toBe(3);
  });

  it("runs only after the transaction commits: the sync sees the committed mirror", async () => {
    let seen: unknown;
    const syncExtraSites = vi.fn(async (accountId: string) => {
      seen = (await db.select().from(subscriptions).where(eq(subscriptions.accountId, accountId)))[0]?.plan;
    });
    remote.set("sub_pro", agencyNoExtra());
    await handleStripeEvent(db, ev("evt_up", "customer.subscription.updated", agencyNoExtra()), { retrieveSubscription, retrieveCharge, sendEmail, now, syncExtraSites } as never);
    expect(syncExtraSites).toHaveBeenCalledWith("acct_p");
    expect(seen).toBe("agency");
  });

  it("leaving Agency syncs too (removes a leftover extra-site item)", async () => {
    const agency = sub(agencyAnnual, { id: "sub_agency_p", customer: "cus_pro" });
    remote.set("sub_agency_p", agency);
    await handleStripeEvent(db, ev("evt_1", "customer.subscription.created", agency), deps());
    syncExtraSites.mockClear();
    const pro = sub(proMonthly, { id: "sub_agency_p" });
    remote.set("sub_agency_p", pro);
    await handleStripeEvent(db, ev("evt_2", "customer.subscription.updated", pro), deps());
    expect(syncExtraSites).toHaveBeenCalledWith("acct_p");
  });

  it("a Pro-only event makes no extra-site sync", async () => {
    remote.set("sub_pro", sub(proMonthly));
    await handleStripeEvent(db, ev("evt_p", "customer.subscription.updated", sub(proMonthly)), deps());
    expect(syncExtraSites).not.toHaveBeenCalled();
  });

  it("a sync failure is logged by error name and does not fail the webhook", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = Object.assign(new Error("sk_live_secret leaked?"), { name: "StripeConnectionError" });
    const syncExtraSites = vi.fn(async () => { throw boom; });
    remote.set("sub_pro", agencyNoExtra());
    await expect(
      handleStripeEvent(db, ev("evt_up", "customer.subscription.updated", agencyNoExtra()), { retrieveSubscription, retrieveCharge, sendEmail, now, syncExtraSites } as never),
    ).resolves.toBeUndefined();
    expect(await db.select().from(stripeEvents)).toHaveLength(1);
    expect((await mirror("sub_pro")).plan).toBe("agency");
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).toContain("StripeConnectionError");
    expect(logged).not.toContain("sk_live_secret");
    error.mockRestore();
  });

  it("a duplicate event does not sync again", async () => {
    remote.set("sub_pro", agencyNoExtra());
    const e = ev("evt_up", "customer.subscription.updated", agencyNoExtra());
    await handleStripeEvent(db, e, deps());
    await handleStripeEvent(db, e, deps());
    expect(syncExtraSites).toHaveBeenCalledTimes(1);
  });
});

describe("stripeEventDeps: Stripe reads inside the webhook transaction are bounded", () => {
  it("passes { timeout: 5000, maxNetworkRetries: 0 } on subscription and charge reads", async () => {
    const client = {
      subscriptions: { retrieve: vi.fn(async (id: string) => ({ id })) },
      charges: { retrieve: vi.fn(async (id: string) => ({ id })) },
    };
    const d = stripeEventDeps(client as unknown as Stripe);
    await d.retrieveSubscription("sub_1");
    await d.retrieveCharge!("ch_1");
    expect(client.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", { expand: ["items.data.price.product"] }, IN_LOCK_STRIPE_OPTIONS);
    expect(client.charges.retrieve).toHaveBeenCalledWith("ch_1", {}, IN_LOCK_STRIPE_OPTIONS);
    expect(IN_LOCK_STRIPE_OPTIONS).toEqual({ timeout: 5_000, maxNetworkRetries: 0 });
  });

  it("a Stripe timeout fails the event without writing the idempotency row (Stripe retries it)", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_p", stripeCustomerId: "cus_pro" });
    const timeout = Object.assign(new Error("Request aborted due to timeout being reached (5000ms)"), { name: "StripeConnectionError" });
    const client = { subscriptions: { retrieve: vi.fn(async () => { throw timeout; }) }, charges: { retrieve: vi.fn() } };
    await expect(
      handleStripeEvent(db, ev("evt_t", "customer.subscription.updated", sub(proMonthly)), { ...stripeEventDeps(client as unknown as Stripe), sendEmail, now, syncExtraSites } as never),
    ).rejects.toThrow(timeout);
    expect(await db.select().from(stripeEvents)).toHaveLength(0);
    expect(await db.select().from(subscriptions)).toHaveLength(0);
  });
});

describe("handleStripeEvent: customer link conflicts alert the operator", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  const session = (patch: Record<string, unknown> = {}) => ({
    id: "cs_1", object: "checkout.session", mode: "subscription", client_reference_id: "acct_a", customer: "cus_pro", subscription: "sub_pro", ...patch,
  });
  const alerts = () => sendEmail.mock.calls.map((c) => c[0]).filter((m) => m.to === "hello@huiformula.com");

  it("checkout names a customer already linked to another account: one alert with account ids and event id only", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_p", stripeCustomerId: "cus_pro" });
    remote.set("sub_pro", sub(proMonthly, { metadata: { accountId: "acct_a" } }));
    await handleStripeEvent(db, ev("evt_co", "checkout.session.completed", session()), deps());
    expect(alerts()).toHaveLength(1);
    const msg = alerts()[0];
    expect(msg.subject).toBe("HUI billing alert: customer link conflict");
    expect(msg.html).toContain("acct_a");
    expect(msg.html).toContain("acct_p");
    expect(msg.html).toContain("evt_co");
    expect(msg.html).not.toContain("owner-");
    // The link is unchanged; the subscription follows the customer's account (object graph).
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_p", stripeCustomerId: "cus_pro" })]);
    expect((await mirror("sub_pro")).accountId).toBe("acct_p");
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("evt_co");
    expect(logged).not.toMatch(/@/);
  });

  it("checkout for an account linked to a different customer: alert, no second link, no mirror", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_original" });
    remote.set("sub_pro", sub(proMonthly, { metadata: { accountId: "acct_a" } }));
    await handleStripeEvent(db, ev("evt_co", "checkout.session.completed", session()), deps());
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].html).toContain("acct_a");
    expect(await db.select().from(billingCustomers)).toEqual([expect.objectContaining({ accountId: "acct_a", stripeCustomerId: "cus_original" })]);
    expect(await mirror("sub_pro")).toBeUndefined();
  });

  it("the same conflict on later events of the subscription alerts only once", async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_original" });
    const s = sub(proMonthly, { metadata: { accountId: "acct_a" } });
    remote.set("sub_pro", s);
    await handleStripeEvent(db, ev("evt_1", "customer.subscription.created", s), deps());
    await handleStripeEvent(db, ev("evt_2", "customer.subscription.updated", s), deps());
    await handleStripeEvent(db, ev("evt_3", "checkout.session.completed", session()), deps());
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].html).toContain("evt_1");
    // The marker is per conflict kind, so a different conflict on this subscription would still alert.
    expect((await db.select().from(stripeEvents)).map((r) => r.id)).toContain("hui_alert:customer_link:account_has_other_customer:sub_pro");
  });

  it("no alert for a normal checkout", async () => {
    remote.set("sub_pro", sub(proMonthly, { metadata: { accountId: "acct_a" } }));
    await handleStripeEvent(db, ev("evt_co", "checkout.session.completed", session()), deps());
    expect(alerts()).toHaveLength(0);
    expect((await mirror("sub_pro")).accountId).toBe("acct_a");
  });
});

describe("handleStripeEvent: operator alerts are retried", () => {
  beforeEach(async () => {
    await db.insert(billingCustomers).values({ accountId: "acct_p", stripeCustomerId: "cus_pro" });
  });
  const refund = (id = "evt_r") => ev(id, "charge.refunded", { id: "ch_1", object: "charge", customer: "cus_pro" });

  it("a failed first send is retried after a backoff and succeeds; the event stays handled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sendEmail.mockRejectedValueOnce(new Error("resend down"));
    await handleStripeEvent(db, refund(), deps());
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail.mock.calls[1][0].subject).toContain("charge.refunded");
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0][0]).toBeGreaterThan(0);
    expect(await db.select().from(stripeEvents)).toHaveLength(1);
    warn.mockRestore();
  });

  it("when every attempt fails, the event is released and the webhook fails so Stripe redelivers it; the redelivery sends the alert", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    sendEmail.mockRejectedValue(new Error("resend down"));
    await expect(handleStripeEvent(db, refund(), deps())).rejects.toBeInstanceOf(OperatorAlertNotSentError);
    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect(await db.select().from(stripeEvents)).toHaveLength(0);
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    await handleStripeEvent(db, refund(), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await db.select().from(stripeEvents)).toHaveLength(1);
    warn.mockRestore();
    error.mockRestore();
  });

  it("a conflict alert that never sends releases its once-only marker too, so the redelivery alerts again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.insert(billingCustomers).values({ accountId: "acct_a", stripeCustomerId: "cus_original" });
    const s = sub(agencyAnnual, { metadata: { accountId: "acct_a" } });
    remote.set("sub_agency", s);
    sendEmail.mockRejectedValue(new Error("resend down"));
    await expect(handleStripeEvent(db, ev("evt_c", "customer.subscription.created", s), deps())).rejects.toBeInstanceOf(OperatorAlertNotSentError);
    expect(await db.select().from(stripeEvents)).toHaveLength(0);
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    await handleStripeEvent(db, ev("evt_c", "customer.subscription.created", s), deps());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    error.mockRestore();
  });

  it("an event more than a day old is not redelivered for its alert (logged instead)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    sendEmail.mockRejectedValue(new Error("resend down"));
    const old = ev("evt_old", "charge.refunded", { id: "ch_1", object: "charge", customer: "cus_pro" }, Math.floor(Date.parse("2026-12-12T09:00:00Z") / 1000));
    await expect(handleStripeEvent(db, old, deps())).resolves.toBeUndefined();
    expect(await db.select().from(stripeEvents)).toHaveLength(1);
    expect(error.mock.calls.flat().join(" ")).toContain("evt_old");
    warn.mockRestore();
    error.mockRestore();
  });
});
