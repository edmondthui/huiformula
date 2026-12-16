import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); } }));
vi.mock("@/app/billing/actions", () => ({ openBillingPortal: async () => {}, changePlan: async () => {} }));
const stripe = vi.hoisted(() => ({ subscriptions: { retrieve: vi.fn() } }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => stripe, isBillingConfigured: () => true }));

import { BillingOverview } from "@/components/billing/overview";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  stripe.subscriptions.retrieve.mockReset().mockResolvedValue({ id: "sub_1", discounts: [] });
});
afterEach(() => vi.unstubAllEnvs());

const addSites = (n: number, paused = 0) =>
  db.insert(sites).values([
    ...Array.from({ length: n }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com` })),
    ...Array.from({ length: paused }, (_, i) => ({ accountId: "acct", url: `https://p${i}.com`, domain: `p${i}.com`, pausedAt: new Date() })),
  ]);

describe("/dashboard/billing", () => {
  it("signed out goes to sign-in", async () => {
    state.user = null;
    await expect(BillingOverview()).rejects.toMatchObject({ to: "/sign-in?next=/dashboard/billing" });
  });

  it("no plan: links to the plan picker, no Manage billing button", async () => {
    render(await BillingOverview());
    expect(screen.getByRole("link", { name: /choose a plan/i }).getAttribute("href")).toBe("/pricing");
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("beta: no billing needed", async () => {
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    render(await BillingOverview());
    expect(screen.getByText("You're in the HUI beta. No billing needed.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("pro: plan, interval, status, renewal date, N of L sites, Manage billing", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year", currentPeriodEnd: new Date("2027-03-05T12:00:00Z") });
    await addSites(3, 1);
    render(await BillingOverview());
    const row = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
    expect(row("Plan")).toBe("Pro");
    expect(row("Billed")).toBe("Annual");
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText(/March 5, 2027/)).toBeTruthy();
    expect(screen.getByText("3 of 5 sites")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
  });

  it("sites billed through Shopify are listed as Billed by Shopify, outside the Stripe plan's site count", async () => {
    vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    await addSites(2);
    const [store] = await db.insert(sites).values({ accountId: "acct", url: "https://store.com/", domain: "store.com" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "fake", status: "active", installedAt: new Date(), billingStatus: "active", billingPlan: "hui-starter" });
    await db.insert(connections).values({ siteId: store.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    render(await BillingOverview());
    expect(screen.getByText("2 of 5 sites")).toBeTruthy();
    const shopify = screen.getByRole("region", { name: "Billed by Shopify" });
    expect(within(shopify).getByText("store.com")).toBeTruthy();
    expect(within(shopify).getByText("Billed by Shopify")).toBeTruthy();
    expect(within(shopify).getByRole("link", { name: "Change plan in Shopify" }).getAttribute("href")).toBe(
      "https://admin.shopify.com/store/hui-dev-test/charges/hui-seo/pricing_plans",
    );
  });

  it("a Shopify-only account sees its store's plan link next to the no-plan line", async () => {
    vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
    const [store] = await db.insert(sites).values({ accountId: "acct", url: "https://store.com/", domain: "store.com" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "fake", status: "active", installedAt: new Date() });
    await db.insert(connections).values({ siteId: store.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    render(await BillingOverview());
    const shopify = screen.getByRole("region", { name: "Billed by Shopify" });
    expect(within(shopify).getByRole("link", { name: "Choose a plan in Shopify" })).toBeTruthy();
  });

  it("past_due shows the payment-failed line", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "past_due", plan: "starter", interval: "month" });
    render(await BillingOverview());
    expect(screen.getByText("Payment failed — update your card")).toBeTruthy();
  });

  it("agency shows included + extra sites", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month", extraSites: 4 });
    await addSites(14);
    render(await BillingOverview());
    expect(screen.getByText("14 sites (10 included + 4 extra)")).toBeTruthy();
  });

  it("agency with no extra sites reads '10 sites included', without '+ 0 extra'", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month" });
    await addSites(7);
    render(await BillingOverview());
    expect(screen.getByText("7 sites (10 sites included)")).toBeTruthy();
    expect(screen.queryByText(/\+ 0 extra/)).toBeNull();
  });

  it("agency with extra sites: an in-app Change plan form, no support email line", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year", extraSites: 2 });
    await addSites(12);
    render(await BillingOverview());
    expect(screen.queryByText(/hello@huiformula\.com/)).toBeNull();
    expect(screen.getByRole("button", { name: "Change plan" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
  });

  it("Change plan form: every plan and both intervals with prices, current one checked, what-happens line", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    render(await BillingOverview());
    const starter = screen.getByRole("radio", { name: /Starter/ }) as HTMLInputElement;
    const pro = screen.getByRole("radio", { name: /Pro/ }) as HTMLInputElement;
    const agency = screen.getByRole("radio", { name: /Agency/ }) as HTMLInputElement;
    expect([starter.value, pro.value, agency.value]).toEqual(["starter", "pro", "agency"]);
    expect(pro.checked).toBe(true);
    expect(starter.checked || agency.checked).toBe(false);
    expect(screen.getByRole("radio", { name: /Pro/ }).closest("label")?.textContent).toMatch(/Current/);
    expect(screen.getByText(/\$129\/mo/)).toBeTruthy();
    expect(screen.getByText(/\$2,790\/yr/)).toBeTruthy();
    const monthly = screen.getByRole("radio", { name: /Monthly/ }) as HTMLInputElement;
    const annual = screen.getByRole("radio", { name: /Annual/ }) as HTMLInputElement;
    expect([monthly.value, annual.value]).toEqual(["month", "year"]);
    expect(monthly.checked).toBe(true);
    expect(screen.getByText("Upgrades are charged now, prorated. Downgrades become credit on your next invoice. Sites over the new plan's limit are paused, not deleted. Moving to Agency resumes paused sites, and each site past 10 is charged now, prorated.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change plan" })).toBeTruthy();
  });

  it("past_due: no Change plan form (fix the card first)", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "past_due", plan: "pro", interval: "month" });
    render(await BillingOverview());
    expect(screen.queryByRole("button", { name: "Change plan" })).toBeNull();
  });

  describe("founding discount notice", () => {
    const FOUNDING_LINE = "Switching to monthly ends your Founding 30% discount.";
    it("shows for an annual owner whose subscription has the founding discount", async () => {
      stripe.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", discounts: [{ id: "di_1", source: { type: "coupon", coupon: "founding-agency" } }] });
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year" });
      render(await BillingOverview());
      expect(screen.getByText(FOUNDING_LINE)).toBeTruthy();
      expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", { expand: ["discounts"] }, { timeout: 5_000, maxNetworkRetries: 0 });
    });
    it("does not show without the founding discount (another coupon, or none)", async () => {
      stripe.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", discounts: [{ id: "di_2", source: { type: "coupon", coupon: "promo-10" } }] });
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year" });
      render(await BillingOverview());
      expect(screen.queryByText(FOUNDING_LINE)).toBeNull();
    });
    it("monthly owners are never asked (no Stripe read)", async () => {
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month" });
      render(await BillingOverview());
      expect(screen.queryByText(FOUNDING_LINE)).toBeNull();
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });
    it("a failed Stripe read hides the line instead of breaking the page", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      stripe.subscriptions.retrieve.mockRejectedValue(Object.assign(new Error("timeout"), { name: "StripeConnectionError" }));
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year" });
      render(await BillingOverview());
      expect(screen.queryByText(FOUNDING_LINE)).toBeNull();
      expect(screen.getByRole("button", { name: "Change plan" })).toBeTruthy();
      warn.mockRestore();
    });
  });

  it.each([
    ["changed", "Your plan is changing. It can take a few seconds to show here."],
    ["unchanged", "You're already on that plan."],
    ["confirming", "We're confirming your plan change. Refresh in a minute."],
  ])("?plan=%s shows a notice", async (plan, text) => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    render(await BillingOverview({ searchParams: Promise.resolve({ plan }) }));
    expect(screen.getByText(text)).toBeTruthy();
  });

  it("?plan=payment_failed says the payment didn't go through and offers the Portal", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    render(await BillingOverview({ searchParams: Promise.resolve({ plan: "payment_failed" }) }));
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toContain("Your payment didn't go through, so your plan didn't change. Update your payment method and try again.");
    expect(within(notice).getByRole("button", { name: "Update payment method" })).toBeTruthy();
  });

  it("cancel_at earlier than the period end: Ends on uses cancel_at", async () => {
    await db.insert(subscriptions).values({
      id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year",
      currentPeriodEnd: new Date("2027-06-01T12:00:00Z"), cancelAtPeriodEnd: true, cancelAt: new Date("2027-02-14T12:00:00Z"),
    });
    render(await BillingOverview());
    expect(screen.getByText(/Ends on February 14, 2027/)).toBeTruthy();
    expect(screen.queryByText(/June 1, 2027/)).toBeNull();
  });

  it("cancel at period end says when it ends", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2027-01-10T12:00:00Z"), cancelAtPeriodEnd: true });
    render(await BillingOverview());
    expect(screen.getByText(/Ends on January 10, 2027/)).toBeTruthy();
  });
});
