import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); } }));
vi.mock("@/app/billing/actions", () => ({ openBillingPortal: async () => {}, changePlan: async () => {}, cancelShopifyPlan: async () => {}, cancelDuplicateCharge: async () => {} }));
const stripe = vi.hoisted(() => ({ subscriptions: { retrieve: vi.fn() } }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => stripe, isBillingConfigured: () => true }));

import { BillingOverview } from "@/components/billing/overview";

const SHOP = "dev-test.myshopify.com";
const END = new Date("2099-01-15T12:00:00Z");
const END_TEXT = "January 15, 2099";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  await db.insert(user).values({ id: "acct", name: "Acct", email: "me@example.com", emailVerified: true });
  stripe.subscriptions.retrieve.mockReset().mockResolvedValue({ id: "sub_1", discounts: [] });
});
afterEach(() => vi.unstubAllEnvs());

async function site(domain: string): Promise<string> {
  const [row] = await db.insert(sites).values({ accountId: "acct", url: `https://${domain}/`, domain }).returning();
  return row.id;
}

async function store(
  shopDomain: string,
  opts: { plan?: PlanId; interval?: Interval; billingStatus?: "active" | "none"; status?: "active" | "error" | "uninstalled"; test?: boolean; shopName?: string | null; periodEnd?: Date | null } = {},
) {
  await db.insert(shopifyInstallations).values({
    shopDomain,
    shopName: opts.shopName === undefined ? "Dev Test" : opts.shopName,
    shopGid: "gid://shopify/Shop/1",
    accessEnc: "shpat_secret",
    appId: "fake",
    status: opts.status ?? "active",
    installedAt: new Date("2026-01-01T00:00:00Z"),
    billingPlan: opts.plan ?? "pro",
    billingStatus: opts.billingStatus ?? "active",
    billingInterval: opts.interval ?? "month",
    billingPeriodEnd: opts.periodEnd === undefined ? END : opts.periodEnd,
    billingSubscriptionId: "gid://shopify/AppSubscription/9",
    billingTest: opts.test ?? false,
  });
}

async function linked(domain: string, shopDomain: string) {
  const id = await site(domain);
  await db.insert(connections).values({ siteId: id, platform: "shopify", status: "active", shopDomain, secretEnc: "", capabilities: [] });
}

const UNCONFIRMED = "We couldn't confirm the cancellation with Shopify. Check your plan here in a minute, then try again.";
/** Opens a control's inline confirm and returns its group. */
function openConfirm(label: string): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: label }));
  // The confirm form, not the card plan's own radio group.
  return screen.getAllByRole("group").find((g) => g.tagName === "FORM")!;
}
const postedShop = (group: HTMLElement, label: string) =>
  (within(group).getByRole("button", { name: label }).closest("form")!.querySelector("input[name=shop]") as HTMLInputElement).value;

const row = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
const STRIPE_CONTROLS = ["Manage billing", "Update payment method"];

function expectNoStripeControls() {
  for (const name of STRIPE_CONTROLS) expect(screen.queryByRole("button", { name })).toBeNull();
  // The Stripe change-plan form is a radio list with a submit button; the Shopify card has a link.
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("link", { name: /pricing/i })).toBeNull();
  for (const a of screen.queryAllByRole("link")) expect(a.getAttribute("href")).not.toBe("/pricing");
}

describe("/dashboard/billing for plans billed through Shopify", () => {
  it("shows Billed through Shopify in the store with Change plan and no Stripe controls", async () => {
    await store(SHOP, { plan: "pro", interval: "year" });
    await linked("store.com", SHOP);
    await site("b.com");
    const { container } = render(await BillingOverview());
    expect(row("Plan")).toBe("Pro");
    expect(row("Billed")).toBe("Annual");
    expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
    expect(row("Sites")).toBe("2 of 5 sites");
    expect(screen.getByText(`Renews ${END_TEXT}`)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByText(/Test charge/)).toBeNull();
    expect(screen.queryByText(/don't count toward/)).toBeNull();
    expectNoStripeControls();
    expect(container.innerHTML).not.toMatch(/shpat_|gid:\/\/|admin\.shopify\.com/);
  });

  it("names the store by its domain when Shopify gave no name", async () => {
    await store(SHOP, { shopName: null });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText(`Billed through Shopify in ${SHOP}`)).toBeTruthy();
  });

  it("marks a test charge", async () => {
    await store(SHOP, { test: true });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Test charge: this development store is not billed. It covers this store only.")).toBeTruthy();
  });

  it("a waiting downgrade shows Changes to Starter on the cycle end date, keeps Pro as the plan and still counts sites against Pro", async () => {
    await store(SHOP, { plan: "starter", interval: "month", periodEnd: END });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await linked("store.com", SHOP);
    await site("b.com");
    await site("c.com");
    render(await BillingOverview());
    expect(row("Plan")).toBe("Pro");
    expect(row("Sites")).toBe("3 of 5 sites");
    expect(screen.getByText(`Changes to Starter on ${END_TEXT}`)).toBeTruthy();
    expect(screen.queryByText(/^Renews/)).toBeNull();
    expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expectNoStripeControls();
  });

  it("a higher plan Shopify bills later shows as the change to come; the paid plan is the plan, and what a cancel keeps", async () => {
    const paidUntil = new Date(Date.now() + 200 * 86_400_000);
    const day = paidUntil.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    await store(SHOP, { plan: "agency", interval: "month", periodEnd: new Date(Date.now() + 30 * 86_400_000) });
    await db.update(shopifyInstallations).set({ billingBillsFrom: paidUntil });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "starter", interval: "year", endsAt: paidUntil });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(row("Plan")).toBe("Starter");
    expect(row("Sites")).toBe("1 of 1 site");
    expect(screen.getByText(`Changes to Agency on ${day}, billed monthly`)).toBeTruthy();
    expect(screen.getByText(`Cancelling stops the Shopify charge. Nothing is charged again. You keep Starter until ${day}.`)).toBeTruthy();
  });

  it("an approved plan with nothing paid for until Shopify bills it: no plan yet, when it starts, and a way to cancel it", async () => {
    await store(SHOP, { plan: "pro", interval: "month" });
    const from = new Date(Date.now() + 10 * 86_400_000);
    await db.update(shopifyInstallations).set({ billingBillsFrom: from });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("You don't have a plan yet.")).toBeTruthy();
    const day = from.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    expect(screen.getByRole("heading", { name: `Pro starts on ${day}` })).toBeTruthy();
    expect(screen.getByText("Shopify charges Dev Test for it that day. To start sooner, choose another plan.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel Pro" })).toBeTruthy();
    expectNoStripeControls();
  });

  it("a waiting change of interval says how it is billed", async () => {
    await store(SHOP, { plan: "pro", interval: "month" });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "year", endsAt: END });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(row("Billed")).toBe("Annual");
    expect(screen.getByText(`Changes to Pro on ${END_TEXT}, billed monthly`)).toBeTruthy();
  });

  it("no Changes line for an unapproved pending change, or for a remainder left by a cancel or an uninstall", async () => {
    // A pending change HUI created but the merchant never approved: only an id, no remainder.
    await store(SHOP, { plan: "pro", interval: "month" });
    await db.update(shopifyInstallations).set({ billingPendingSubscriptionId: "gid://shopify/AppSubscription/10", billingPendingCreatedAt: new Date() });
    await linked("store.com", SHOP);
    const first = render(await BillingOverview());
    expect(screen.queryByText(/Changes to/)).toBeNull();
    expect(screen.getByText(`Renews ${END_TEXT}`)).toBeTruthy();
    expect(first.container.innerHTML).not.toContain("gid://");
    first.unmount();

    // The store was uninstalled: only its remainder is left.
    await db.update(shopifyInstallations).set({ status: "uninstalled", billingStatus: "none", billingPlan: null, billingPendingSubscriptionId: null });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    render(await BillingOverview());
    expect(row("Plan")).toBe("Pro");
    expect(screen.queryByText(/Changes to/)).toBeNull();
    expect(screen.queryByText(/^Renews/)).toBeNull();
    expectNoStripeControls();
  });

  it("a remainder with no installed store says to install HUI instead of offering Change plan", async () => {
    await store(SHOP, { status: "uninstalled", billingStatus: "none" });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(row("Plan")).toBe("Pro");
    expect(screen.getByText("Install HUI in a Shopify store to choose a plan.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Change plan" })).toBeNull();
  });

  it("the page heading comes first whichever plan is shown first", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "past_due", plan: "agency", interval: "month" });
    await store(SHOP, { plan: "starter" });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    const headings = screen.getAllByRole("heading");
    expect(headings[0]!.tagName).toBe("H1");
    expect(headings[0]!.textContent).toBe("Billing");
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByText("Payment failed. Update your card.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("\u2014");
  });

  it("?plan=checked shows its notice on the no-plan card too", async () => {
    await store(SHOP, { billingStatus: "none" });
    await linked("store.com", SHOP);
    render(await BillingOverview({ searchParams: Promise.resolve({ plan: "checked" }) }));
    expect(screen.getByRole("status").textContent).toBe("Back from Shopify. This is the plan Shopify has on record.");
  });

  it("lists a second store with a charge", async () => {
    await store(SHOP, { plan: "pro" });
    await store("second.myshopify.com", { plan: "starter", shopName: "Second" });
    await linked("store.com", SHOP);
    await linked("second.com", "second.myshopify.com");
    render(await BillingOverview());
    expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
    const dup = screen.getByRole("region", { name: "Another store with a charge" });
    expect(within(dup).getByText("You are paying for HUI in more than one store. One plan covers your whole account.")).toBeTruthy();
    expect(within(dup).getByText("Second")).toBeTruthy();
    expect(within(dup).queryByText("Dev Test")).toBeNull();
  });

  it("shows both plans when Stripe and Shopify are live", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { plan: "pro" });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
    expect(screen.getByText("Your card plan ends on March 5, 2099. Your plan is billed through Shopify.")).toBeTruthy();
    expectNoStripeControls();
  });

  it("a card plan set to end says when, even above the Shopify plan", async () => {
    await db.insert(subscriptions).values({
      id: "sub_1",
      accountId: "acct",
      status: "active",
      plan: "agency",
      interval: "month",
      currentPeriodEnd: new Date("2099-03-05T12:00:00Z"),
      cancelAtPeriodEnd: true,
      cancelAt: new Date("2099-02-01T12:00:00Z"),
    });
    await store(SHOP, { plan: "starter" });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Your card plan ends on February 1, 2099. Your plan is billed through Shopify.")).toBeTruthy();
    expect(screen.queryByText(/so it stays/)).toBeNull();
    expectNoStripeControls();
  });

  it("a higher card plan beside a Shopify charge stays, and says to cancel the Shopify charge", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { plan: "starter" });
    await linked("store.com", SHOP);
    const { container } = render(await BillingOverview());
    expect(screen.getByText("Your card plan is higher than your Shopify plan, so it stays. Cancel the Shopify charge to stop paying twice.")).toBeTruthy();
    expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
    expect(container.textContent).not.toContain("\u2014");
    expectNoStripeControls();
  });

  it("a test charge as the whole plan covers one site, its own store's, on any tier", async () => {
    await store(SHOP, { plan: "agency", test: true });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(row("Sites")).toBe("1 of 1 site");
    expect(screen.queryByRole("region", { name: /^Test charge in/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Change plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
  });

  it("a card plan beside a test charge keeps its Stripe controls; the test charge has its own card", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { plan: "agency", test: true });
    await linked("store.com", SHOP);
    const { container } = render(await BillingOverview());
    expect(row("Plan")).toBe("Starter");
    expect(row("Sites")).toBe("1 of 1 site");
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
    const card = within(screen.getByRole("region", { name: "Test charge in Dev Test" }));
    expect(card.getByText("Test charge: this development store is not billed. It covers this store only.")).toBeTruthy();
    expect(card.getByText("Agency")).toBeTruthy();
    expect(card.getByRole("link", { name: "Change test plan" }).getAttribute("href")).toBe("/dashboard/billing/plan?move=1&plan=agency&interval=month");
    const group = openConfirm("Cancel test charge");
    expect(group.textContent).toContain("Cancel the test charge in Dev Test? Your own plan doesn't change.");
    expect(postedShop(group, "Cancel test charge")).toBe(SHOP);
    expect(container.innerHTML).not.toMatch(/shpat_|gid:\/\/|\u2014/);
  });

  it("a real store's plan beside a test charge: the plan is the real one, and no duplicate is announced", async () => {
    await store("real.myshopify.com", { plan: "starter", shopName: "Real" });
    await store(SHOP, { plan: "agency", test: true });
    await linked("real.com", "real.myshopify.com");
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(row("Plan")).toBe("Starter");
    expect(screen.getByText("Billed through Shopify in Real")).toBeTruthy();
    expect(screen.queryByText(/paying for HUI in more than one store/)).toBeNull();
    const card = within(screen.getByRole("region", { name: "Test charge in Dev Test" }));
    expect(card.queryByRole("link")).toBeNull();
    expect(card.getByRole("button", { name: "Cancel test charge" })).toBeTruthy();
  });

  it("a card plan beside paid time left stays, and is never said to end", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { billingStatus: "none" });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Your card plan stays, because no Shopify store is charged for your plan now.")).toBeTruthy();
    expect(screen.queryByText(/Your card plan ends/)).toBeNull();
  });

  it("a card plan above the live Shopify charge stays even while paid Shopify time on its tier is left", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2099-03-05T12:00:00Z") });
    await store(SHOP, { plan: "starter" });
    await linked("store.com", SHOP);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    render(await BillingOverview());
    expect(screen.getByText("Your card plan is higher than your Shopify plan, so it stays. Cancel the Shopify charge to stop paying twice.")).toBeTruthy();
  });

  it("a Shopify-route account without a plan links to the picker, not to /pricing", async () => {
    await store(SHOP, { billingStatus: "none" });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("You don't have a plan yet.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByText(/don't count toward/)).toBeNull();
    expectNoStripeControls();
  });

  it("a Stripe-route account without a plan still links to /pricing", async () => {
    render(await BillingOverview());
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/pricing");
  });

  it("an uninstalled store's stale active status is not shown as a plan", async () => {
    await store(SHOP, { status: "uninstalled", billingStatus: "active", plan: "agency" });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.queryByText(/Billed through Shopify/)).toBeNull();
    expect(screen.queryByText("Agency")).toBeNull();
    expect(screen.getByText("You don't have a plan yet.")).toBeTruthy();
  });
  it("the billing store's card offers Cancel plan for that store, and says what cancelling keeps", async () => {
    // Within the longest cycle HUI keeps paid time for (a year), as the action requires.
    const soon = new Date(Date.now() + 20 * 86_400_000);
    const soonText = soon.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    await store(SHOP, { plan: "pro", interval: "month", periodEnd: soon });
    await linked("store.com", SHOP);
    const { container } = render(await BillingOverview());
    expect(screen.getByText(`Cancelling stops the Shopify charge. Nothing is charged again. You keep Pro until ${soonText}.`)).toBeTruthy();
    const confirm = openConfirm("Cancel plan");
    expect(within(confirm).getByText(`Cancel your plan? You keep Pro until ${soonText}.`)).toBeTruthy();
    expect(postedShop(confirm, "Cancel plan")).toBe(SHOP);
    expect(within(confirm).getByRole("button", { name: "Keep plan" })).toBeTruthy();
    expect(container.textContent).not.toContain("\u2014");
  });

  it("annual paid, the same tier monthly waiting: cancelling keeps the paid year, not the new charge's own period", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000);
    const text = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    await store(SHOP, { plan: "pro", periodEnd: day(29) });
    await linked("store.com", SHOP);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "year", endsAt: day(20) });
    render(await BillingOverview());
    expect(row("Renewal")).toBe(`Changes to Pro on ${text(day(20))}, billed monthly`);
    expect(within(openConfirm("Cancel plan")).getByText(`Cancel your plan? You keep Pro until ${text(day(20))}.`)).toBeTruthy();
  });

  it.each([
    ["missing", null],
    ["past", new Date("2020-01-01T00:00:00Z")],
  ])("with a %s cycle end it says HUI checks with Shopify first", async (_, periodEnd) => {
    await store(SHOP, { plan: "pro", periodEnd });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Cancelling stops the Shopify charge. Nothing is charged again. If no paid time is left, your plan ends as soon as you cancel.")).toBeTruthy();
    expect(within(openConfirm("Cancel plan")).getByText("Cancel your plan? HUI checks the end date with Shopify first. If no paid time is left, your plan ends now.")).toBeTruthy();
  });

  it("cancelling a test charge says the plan ends now", async () => {
    await store(SHOP, { plan: "pro", test: true, periodEnd: new Date(Date.now() + 20 * 86_400_000) });
    await linked("store.com", SHOP);
    render(await BillingOverview());
    expect(screen.getByText("Cancelling stops the Shopify charge. Nothing is charged again. This is a test charge, so your plan ends as soon as you cancel.")).toBeTruthy();
    expect(within(openConfirm("Cancel plan")).getByText("Cancel your plan? This is a test charge, so your plan ends now.")).toBeTruthy();
  });


  it("Cancel is offered only for the billing store, and no store is listed twice", async () => {
    // Agency time left in the first store, now on Starter; a second store bills Pro, so it is the billing store.
    await store(SHOP, { plan: "starter" });
    await linked("store.com", SHOP);
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "agency", interval: "month", endsAt: END });
    await store("second.myshopify.com", { plan: "pro", shopName: "Second" });
    await linked("second.com", "second.myshopify.com");
    render(await BillingOverview());
    expect(screen.getAllByRole("button", { name: "Cancel plan" })).toHaveLength(1);
    const confirm = openConfirm("Cancel plan");
    expect(postedShop(confirm, "Cancel plan")).toBe("second.myshopify.com");
    expect(within(confirm).getByText(`Cancel your plan? You keep Agency until ${END_TEXT}.`)).toBeTruthy();
    const dup = screen.getByRole("region", { name: "Another store with a charge" });
    expect(within(dup).getAllByRole("listitem")).toHaveLength(1);
    expect(within(dup).getByText("Dev Test")).toBeTruthy();
  });

  it("a cancel that ended the plan at once, and a store HUI lost access to, have their own copy", async () => {
    const ended = render(await BillingOverview({ searchParams: Promise.resolve({ plan: "cancelled_now" }) }));
    expect(screen.getByRole("status").textContent).toBe("Your Shopify plan is cancelled and has ended.");
    ended.unmount();
    render(await BillingOverview({ searchParams: Promise.resolve({ plan: "cancel_reconnect" }) }));
    expect(screen.getByRole("status").textContent).toBe("HUI lost access to your Shopify store, so it couldn't cancel. Open HUI from Apps in your Shopify admin, or install it again, then cancel here.");
  });

  it("a remainder left by a cancel or an uninstall shows the end date and offers Choose a plan, no Cancel and no Stripe controls", async () => {
    // Cancelled in HUI: the store still has HUI, its charge is gone.
    await store(SHOP, { billingStatus: "none", plan: undefined });
    await db.update(shopifyInstallations).set({ billingPlan: null, billingSubscriptionId: null, billingPeriodEnd: null });
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await linked("store.com", SHOP);
    await site("b.com");
    const first = render(await BillingOverview());
    expect(screen.getByText(`Your plan runs until ${END_TEXT}.`)).toBeTruthy();
    expect(row("Plan")).toBe("Pro");
    expect(screen.getByText(`Paid through Shopify until ${END_TEXT}`)).toBeTruthy();
    expect(row("Sites")).toBe("2 of 5 sites");
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByRole("button", { name: /Cancel/ })).toBeNull();
    expect(screen.queryByText(/Billed through Shopify/)).toBeNull();
    expectNoStripeControls();
    first.unmount();

    // HUI removed from the store; another store still has HUI, so a new plan can be chosen there.
    await db.update(shopifyInstallations).set({ status: "uninstalled" });
    await db.update(connections).set({ status: "disconnected" });
    await store("second.myshopify.com", { billingStatus: "none", shopName: "Second" });
    await linked("second.com", "second.myshopify.com");
    render(await BillingOverview());
    expect(screen.getByText(`HUI was removed from Dev Test. Your plan ends on ${END_TEXT}.`)).toBeTruthy();
    expect(screen.getByText(`Paid through Shopify until ${END_TEXT}`)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByRole("button", { name: /Cancel/ })).toBeNull();
    expectNoStripeControls();
  });

  it("a live lower charge in another store during a remainder is the billing store, with Cancel plan, not a duplicate", async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, shopName: "Dev Test", plan: "pro", interval: "month", endsAt: END });
    await store("second.myshopify.com", { plan: "starter", shopName: "Second" });
    await linked("second.com", "second.myshopify.com");
    render(await BillingOverview());
    expect(screen.getByText("Starter is also billed through Shopify in Second.")).toBeTruthy();
    const confirm = openConfirm("Cancel plan");
    expect(postedShop(confirm, "Cancel plan")).toBe("second.myshopify.com");
    expect(within(confirm).getByText(`Cancel your plan? You keep Pro until ${END_TEXT}.`)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Another store with a charge" })).toBeNull();
  });

  it('after shop/redact it says "your store"', async () => {
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: null, shopName: null, plan: "agency", interval: "year", endsAt: END });
    await site("a.com");
    render(await BillingOverview());
    expect(screen.getByText(`HUI was removed from your store. Your plan ends on ${END_TEXT}.`)).toBeTruthy();
    expect(row("Plan")).toBe("Agency");
    expect(screen.getByText("Install HUI in a Shopify store to choose a plan.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cancel/ })).toBeNull();
    expectNoStripeControls();
  });

  it("each duplicate store has Cancel this store's charge, and a failed cancel shows fixed copy", async () => {
    await store(SHOP, { plan: "pro" });
    await store("second.myshopify.com", { plan: "starter", shopName: "Second" });
    await linked("store.com", SHOP);
    await linked("second.com", "second.myshopify.com");
    render(await BillingOverview({ searchParams: Promise.resolve({ plan: "duplicate_cancel_failed" }) }));
    const dup = screen.getByRole("region", { name: "Another store with a charge" });
    const confirm = openConfirm("Cancel this store's charge");
    expect(dup.contains(confirm)).toBe(true);
    expect(within(confirm).getByText("Cancel this store's charge? Shopify credits the unused part.")).toBeTruthy();
    expect(postedShop(confirm, "Cancel this store's charge")).toBe("second.myshopify.com");
    expect(within(confirm).getByRole("button", { name: "Keep charge" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(UNCONFIRMED);
  });

  it("a failed Cancel plan shows fixed copy", async () => {
    await store(SHOP, { plan: "pro" });
    await linked("store.com", SHOP);
    render(await BillingOverview({ searchParams: Promise.resolve({ plan: "cancel_failed" }) }));
    expect(screen.getByRole("status").textContent).toBe(UNCONFIRMED);
    expect(screen.getByRole("button", { name: "Cancel plan" })).toBeTruthy();
  });
});
