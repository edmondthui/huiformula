import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import PrivacyPage from "@/app/privacy/page";
import TermsPage from "@/app/terms/page";
import { SiteFooter } from "@/components/site-footer";

describe("legal pages", () => {
  it("renders the privacy policy", () => {
    render(<PrivacyPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeTruthy();
    expect(screen.getByText("Last updated: December 18, 2026")).toBeTruthy();
    expect(screen.getByText(/identifies itself as HUIbot/)).toBeTruthy();
  });

  it("discloses the waitlist and that Stripe processes payments, with no card numbers stored", () => {
    render(<PrivacyPage />);
    expect(screen.getByText(/if you join the pricing waitlist/)).toBeTruthy();
    const billing = screen.getByText(/^Billing:/).closest("li")!.textContent!;
    expect(billing).toMatch(/Payments by card are processed by Stripe/);
    expect(billing).toMatch(/A plan chosen for a Shopify store is billed by Shopify/);
    expect(billing).toMatch(/the store's domain and name, your plan, its status and when the current cycle ends/);
    expect(screen.getByText(/never card numbers/)).toBeTruthy();
    expect(screen.getByText(/^Stripe: payments/)).toBeTruthy();
  });

  it("discloses Search Console use with Google's Limited Use statement", () => {
    render(<PrivacyPage />);
    expect(screen.getByRole("heading", { level: 2, name: "Google Search Console data" })).toBeTruthy();
    expect(screen.getByText(/including\s+the Limited Use requirements/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Google API Services User Data Policy" }).getAttribute("href"),
    ).toBe("https://developers.google.com/terms/api-services-user-data-policy");
  });

  it("describes the voice and story files and the 90-day transcript rule", () => {
    render(<PrivacyPage />);
    expect(screen.getAllByText(/voice file/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/story file/).length).toBeGreaterThan(0);
    expect(screen.getByText(/transcript.*90 days/)).toBeTruthy();
    // Sites are removed only with the account: no promise of a site deletion HUI doesn't offer.
    expect(screen.getByText(/voice file and story file are kept until you delete your account\./)).toBeTruthy();
    expect(screen.queryByText(/until you delete the site/)).toBeNull();
  });

  it("the privacy page names Shopify: store address and name, encrypted access, no customer or order data, deletion after uninstall", () => {
    render(<PrivacyPage />);
    const stored = screen.getByText(/^Shopify connection:/).closest("li")!.textContent!;
    expect(stored).toMatch(/store's address/);
    expect(stored).toMatch(/name/);
    expect(stored).toMatch(/access to the store, encrypted at rest/);
    expect(stored).toMatch(/never reads customer or order data/);
    expect(screen.getByText(/^Your Shopify store: if you connect it, we send it the changes and articles you approve/)).toBeTruthy();
    const kept = screen.getByText(/When you remove HUI from your Shopify store/).textContent!;
    expect(kept).toMatch(/delete HUI's access to it at once/);
    expect(kept).toMatch(/48 hours later/);
  });

  it("renders the terms of service", () => {
    render(<TermsPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Terms of Service" })).toBeTruthy();
    expect(screen.getByText("Last updated: December 18, 2026")).toBeTruthy();
    const shopify = screen.getByText(/^A plan you choose for a Shopify store/).textContent!;
    expect(shopify).toMatch(/billed by Shopify, on your Shopify invoice/);
    expect(shopify).toMatch(/cancel it on HUI.s Billing page or by removing the HUI app from your store/);
    expect(shopify).toMatch(/runs to the end of the cycle you paid for/);
    // Nothing sends a renewal email for a plan Shopify bills: the promise is for card plans only.
    expect(shopify).not.toMatch(/email/i);
    expect(screen.getByText(/Your plan renews automatically/).textContent).toContain("If you pay by card, we will email you before an annual plan renews.");
    // The refund promise is unchanged.
    expect(screen.getByText(/Full refund of your first payment if you ask within 14 days/)).toBeTruthy();
  });

  it("footer links to legal pages, pricing and contact", () => {
    render(<SiteFooter />);
    expect(screen.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
    expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "Pricing" }).getAttribute("href")).toBe("/pricing");
    expect(screen.getByRole("link", { name: "hello@huiformula.com" }).getAttribute("href")).toBe("mailto:hello@huiformula.com");
  });
});

describe("bot page", () => {
  it("renders and privacy links to it", async () => {
    const { default: BotPage } = await import("@/app/bot/page");
    const { unmount } = render(<BotPage />);
    expect(screen.getByRole("heading", { level: 1, name: "HUIbot" })).toBeTruthy();
    expect(screen.getByText(/HUIbot\/1\.0 \(\+https:\/\/huiformula\.com\/bot\)/)).toBeTruthy();
    unmount();
    render(<PrivacyPage />);
    expect(screen.getByRole("link", { name: /about HUIbot/ }).getAttribute("href")).toBe("/bot");
  });
});
