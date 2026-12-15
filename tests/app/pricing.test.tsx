import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/billing/actions", () => ({ startCheckout: async () => {} }));

import PricingPage from "@/app/pricing/page";
import { VerifyNotice } from "@/components/pricing/verify-notice";

const card = (name: string) => screen.getByRole("heading", { level: 3, name }).closest("article") as HTMLElement;
/** The card's big price, read as one string (amount and unit are separate spans), e.g. "$1,290/yr". */
const price = (name: string) => card(name).querySelector("[data-price]")?.textContent;

beforeEach(() => vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123"));
afterEach(() => vi.unstubAllEnvs());

describe("pricing page", () => {
  it("Done-for-you shows the from price and features on both intervals, with no checkout form", async () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    for (let i = 0; i < 2; i++) {
      const dfy = card("Done-for-you");
      expect(price("Done-for-you")).toBe("from $799/site/mo");
      expect(within(dfy).getByText("8 articles/site/month, human-reviewed")).toBeTruthy();
      expect(within(dfy).getByText("We run HUI for you: fixes, articles and a monthly report")).toBeTruthy();
      expect(dfy.querySelector("form")).toBeNull();
      expect(within(dfy).getByRole("link", { name: "Book a call" })).toBeTruthy();
      if (i === 0) await userEvent.click(screen.getByRole("radio", { name: "Monthly" }));
    }
  });

  it("defaults to Annual and shows annual prices", () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    expect(screen.getByRole("radio", { name: "Annual" }).getAttribute("aria-checked")).toBe("true");
    expect(price("Pro")).toBe("$1,290/yr");
    expect(price("Starter")).toBe("$490/yr");
    expect(screen.getByText("Annual billing: 2 months free")).toBeTruthy();
  });

  it("switches to Monthly", async () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    await userEvent.click(screen.getByRole("radio", { name: "Monthly" }));
    expect(price("Pro")).toBe("$129/mo");
    expect(card("Pro").textContent).not.toMatch(/\/yr/);
    expect(within(card("Agency")).queryByText(/Founding Agency/)).toBeNull();
  });

  it("Agency card: extra-site price, founding offer on Annual, best-value badge", () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    const agency = card("Agency");
    expect(within(agency).getByText("+$19/site/mo after 10 sites")).toBeTruthy();
    expect(within(agency).getByText("Founding Agency: 30% off for life (first 50)")).toBeTruthy();
    expect(within(agency).getByText("Best value for agencies")).toBeTruthy();
  });

  it("Agency card on Monthly: the same extra-site line, no founding offer", async () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    await userEvent.click(screen.getByRole("radio", { name: "Monthly" }));
    const agency = card("Agency");
    expect(price("Agency")).toBe("$279/mo");
    expect(within(agency).getByText("+$19/site/mo after 10 sites")).toBeTruthy();
    expect(within(agency).queryByText(/Founding Agency/)).toBeNull();
  });

  it("billing interval radiogroup follows the WAI-ARIA pattern: roving tabindex and arrow keys", async () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    const annual = screen.getByRole("radio", { name: "Annual" });
    const monthly = screen.getByRole("radio", { name: "Monthly" });
    expect(annual.getAttribute("tabindex")).toBe("0");
    expect(monthly.getAttribute("tabindex")).toBe("-1");

    annual.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(monthly.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(monthly);
    expect(monthly.getAttribute("tabindex")).toBe("0");
    expect(annual.getAttribute("tabindex")).toBe("-1");
    expect(price("Pro")).toBe("$129/mo");

    await userEvent.keyboard("{ArrowRight}"); // wraps to the first
    expect(annual.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(annual);

    await userEvent.keyboard("{ArrowLeft}"); // wraps to the last
    expect(monthly.getAttribute("aria-checked")).toBe("true");
    await userEvent.keyboard("{ArrowUp}");
    expect(annual.getAttribute("aria-checked")).toBe("true");
    await userEvent.keyboard("{ArrowDown}");
    expect(monthly.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(monthly);
  });

  it("buttons post plan and interval; Done-for-you books a call", () => {
    const { container } = render(<PricingPage searchParams={Promise.resolve({})} />);
    const pro = card("Pro").querySelector("form") as HTMLFormElement;
    expect((pro.querySelector("input[name=plan]") as HTMLInputElement).value).toBe("pro");
    expect((pro.querySelector("input[name=interval]") as HTMLInputElement).value).toBe("year");
    expect(screen.getByRole("link", { name: "Book a call" }).getAttribute("href")).toBe("mailto:hello@huiformula.com?subject=Done-for-you");
    expect(screen.getByRole("link", { name: /free audit/i }).getAttribute("href")).toBe("/start");
    expect(container.textContent).toContain("Full refund of your first payment if you ask within 14 days: email hello@huiformula.com.");
  });

  it("says under each Choose button that the plan renews automatically at its price until cancelled", async () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    expect(within(card("Pro")).getByText("Renews automatically every year at $1,290 until you cancel. Cancel anytime in Billing.")).toBeTruthy();
    expect(within(card("Agency")).getByText("Renews automatically every year at $2,790 plus any extra sites until you cancel. Cancel anytime in Billing.")).toBeTruthy();
    expect(within(card("Agency")).getByText(/For life means for as long as the subscription stays active/)).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: "Monthly" }));
    expect(within(card("Starter")).getByText("Renews automatically every month at $49 until you cancel. Cancel anytime in Billing.")).toBeTruthy();
  });

  it("has no waitlist form while billing is configured", () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByText(/waitlist/i)).toBeNull();
  });

  it("billing not configured: prices stay, Choose buttons become one waitlist form, Book a call stays", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    render(<PricingPage searchParams={Promise.resolve({})} />);
    expect(price("Pro")).toBe("$1,290/yr");
    expect(screen.queryByRole("button", { name: /^Choose / })).toBeNull();
    for (const name of ["Starter", "Pro", "Agency"]) expect(card(name).querySelector("form")).toBeNull();
    expect(screen.getByText("Paid plans open soon. Leave your email and we'll tell you the day they do.")).toBeTruthy();
    expect(screen.getAllByLabelText("Email")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Notify me" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Book a call" }).getAttribute("href")).toBe("mailto:hello@huiformula.com?subject=Done-for-you");
    await userEvent.click(screen.getByRole("radio", { name: "Monthly" }));
    expect(price("Pro")).toBe("$129/mo");
  });

  it("billing configured: every plan has its Choose button", () => {
    render(<PricingPage searchParams={Promise.resolve({})} />);
    expect(screen.getAllByRole("button", { name: /^Choose / }).map((b) => b.textContent)).toEqual(["Choose Starter", "Choose Pro", "Choose Agency"]);
    expect(screen.queryByText(/Paid plans open soon/)).toBeNull();
  });

  it("shows the verify notice only for billing=verify", async () => {
    render(await VerifyNotice({ searchParams: Promise.resolve({ billing: "verify" }) }));
    expect(screen.getByRole("status").textContent).toBe("Verify your email first, then pick a plan.");
  });

  it("shows no notice otherwise", async () => {
    const { container } = render(await VerifyNotice({ searchParams: Promise.resolve({}) }));
    expect(container.textContent).toBe("");
  });
});
