import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChoosePlanResult } from "@/app/billing/actions";

const choosePlan = vi.hoisted(() => vi.fn<(f: FormData) => Promise<ChoosePlanResult>>());
vi.mock("@/app/billing/actions", () => ({ choosePlan }));

import { PlanPicker, type PlanPickerProps } from "@/components/billing/plan-picker";
import { pickerPlans } from "@/lib/billing/plans";

beforeEach(() => choosePlan.mockReset());

const props = (over: Partial<PlanPickerProps> = {}): PlanPickerProps => ({
  route: "shopify",
  plans: pickerPlans(),
  current: null,
  stores: [{ shopDomain: "dev-test.myshopify.com", shopName: "Dev Test", needsReinstall: false }],
  billingShopName: null,
  pauseWarning: null,
  preselect: null,
  changesTo: null,
  remainderUntil: null,
  move: null,
  change: null,
  ...over,
});

/** The store's plan as the picker's server parent works it out. */
const change = (over: Partial<NonNullable<PlanPickerProps["change"]>> = {}): NonNullable<PlanPickerProps["change"]> => ({
  live: { plan: "pro", interval: "year" },
  kept: null,
  locked: false,
  keptUntil: null,
  nextCharge: null,
  test: false,
  ...over,
});

const choose = (plan: RegExp) => fireEvent.click(screen.getByRole("radio", { name: plan }));
const interval = (name: "Monthly" | "Annual") => fireEvent.click(screen.getByRole("radio", { name }));

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
  });
  return choosePlan.mock.calls.at(-1)![0];
}

describe("PlanPicker", () => {
  it("shows the three plans at PLANS prices for both intervals", () => {
    render(<PlanPicker {...props({ route: "stripe", stores: [] })} />);
    const card = (name: RegExp) => screen.getByRole("radio", { name }).closest("label")!.textContent;
    expect(card(/Starter/)).toContain("$49/mo or $490/yr");
    expect(card(/Pro/)).toContain("$129/mo or $1,290/yr");
    expect(card(/Agency/)).toContain("$279/mo or $2,790/yr");
    expect(card(/Starter/)).toContain("1 site");
    expect(card(/Pro/)).toContain("5 sites");
    expect(card(/Pro/)).toContain("20 articles per site each month");
    expect(screen.getByRole("radio", { name: "Monthly" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Annual" })).toBeTruthy();
  });

  it("Shopify route: Agency says 10 sites and there is no extra-site price and no done-for-you offer", () => {
    render(<PlanPicker {...props()} />);
    const agency = screen.getByRole("radio", { name: /Agency/ }).closest("label")!.textContent!;
    expect(agency).toContain("10 sites");
    expect(document.body.textContent).not.toMatch(/extra site/i);
    expect(document.body.textContent).not.toMatch(/\$19/);
    expect(document.body.textContent).not.toMatch(/done-for-you/i);
    expect(screen.getByText("You approve the charge in Shopify. It appears on your Shopify bill.")).toBeTruthy();
  });

  it("Stripe route shows the extra-site price", () => {
    render(<PlanPicker {...props({ route: "stripe", stores: [] })} />);
    const agency = screen.getByRole("radio", { name: /Agency/ }).closest("label")!.textContent!;
    expect(agency).toContain("+$19 per extra site");
    expect(screen.queryByText("You approve the charge in Shopify. It appears on your Shopify bill.")).toBeNull();
    expect(screen.getByText(/Done-for-you/)).toBeTruthy();
  });

  it("asks which store only when there are several and none is billing", async () => {
    const two = [
      { shopDomain: "one.myshopify.com", shopName: "One", needsReinstall: false },
      { shopDomain: "two.myshopify.com", shopName: null, needsReinstall: false },
    ];
    const { unmount } = render(<PlanPicker {...props({ stores: two })} />);
    const select = screen.getByRole("combobox", { name: "Bill through" }) as HTMLSelectElement;
    expect(select.value).toBe("one.myshopify.com");
    expect(within(select).getByRole("option", { name: "two.myshopify.com" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "two.myshopify.com" } });
    choose(/Pro/);
    choosePlan.mockResolvedValueOnce({ error: "unavailable", message: "Shopify isn't available right now. Try again in a minute." });
    const fd = await submit();
    expect(fd.get("shop")).toBe("two.myshopify.com");
    expect(fd.get("plan")).toBe("pro");
    expect(screen.getByRole("alert").textContent).toBe("Shopify isn't available right now. Try again in a minute.");
    unmount();

    const billing = render(<PlanPicker {...props({ stores: two, billingShopName: "One" })} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Billed through Shopify in One")).toBeTruthy();
    billing.unmount();

    render(<PlanPicker {...props()} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("You'll be billed through Shopify in Dev Test.")).toBeTruthy();
    expect(screen.queryByText("Billed through Shopify in Dev Test")).toBeNull();
  });

  it("a Shopify-route account with no installed store is told to install HUI in a store", () => {
    render(<PlanPicker {...props({ stores: [], remainderUntil: "January 15, 2027" })} />);
    expect(screen.getByText("Install HUI in a Shopify store to choose a plan.")).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Continue/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a store HUI must be installed in again is named and cannot be billed", () => {
    render(<PlanPicker {...props({ stores: [{ shopDomain: "dev-test.myshopify.com", shopName: "Dev Test", needsReinstall: true }] })} />);
    expect(screen.getByText("HUI isn't installed in Dev Test. Install it again from Apps in your Shopify admin to choose a plan.")).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Continue/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the pause confirmation for Agency over 10 sites", async () => {
    render(<PlanPicker {...props({ pauseWarning: { count: 4, date: "March 5, 2027" } })} />);
    choose(/Pro/);
    expect(screen.queryByRole("checkbox")).toBeNull();
    choose(/Agency/);
    const box = screen.getByRole("checkbox", { name: "I understand my 4 newest sites will pause when my card plan ends on March 5, 2027." }) as HTMLInputElement;
    expect(box.required).toBe(true);
    fireEvent.click(box);
    choosePlan.mockResolvedValueOnce({ error: "unavailable", message: "x" });
    expect((await submit()).get("confirmPause")).toBe("on");
  });

  it("a downgrade choice says the plan changes at the end of the paid cycle and an upgrade choice does not", () => {
    const LINE = "Your plan changes at the end of the cycle you have paid for. Until then you keep Pro.";
    render(<PlanPicker {...props({ current: { plan: "pro", interval: "year" }, billingShopName: "Dev Test", change: change() })} />);
    choose(/Starter/);
    interval("Annual");
    expect(screen.getByText(LINE)).toBeTruthy();
    choose(/Pro/);
    interval("Monthly");
    expect(screen.getByText(LINE)).toBeTruthy();
    choose(/Agency/);
    expect(screen.queryByText(LINE)).toBeNull();
    choose(/Pro/);
    interval("Annual");
    expect(screen.queryByText(LINE)).toBeNull();
  });

  describe("while a downgrade waits (Agency paid, or Pro paid, Starter next)", () => {
    const LATER = /^Your plan changes at the end of the cycle/;
    const UNDO = "You keep Agency. Your next charge is on January 20, 2027.";
    const waiting = (kept: "pro" | "agency", locked = false) =>
      props({
        current: { plan: kept, interval: "month" },
        billingShopName: "Dev Test",
        changesTo: { plan: "starter", date: "January 15, 2027" },
        change: change({ live: { plan: "starter", interval: "month" }, kept: { plan: kept, interval: "month" }, locked, keptUntil: "January 15, 2027", nextCharge: "January 20, 2027" }),
      });

    it("the paid plan again: it is kept and the next charge is at the cycle end", () => {
      render(<PlanPicker {...waiting("agency")} />);
      choose(/Agency/);
      expect(screen.getByText(UNDO)).toBeTruthy();
      expect(screen.queryByText(LATER)).toBeNull();
    });

    it("a plan between the two: it waits, and the paid plan is kept until then", () => {
      render(<PlanPicker {...waiting("agency")} />);
      choose(/Pro/);
      expect(screen.getByText("Your plan changes at the end of the cycle you have paid for. Until then you keep Agency.")).toBeTruthy();
      expect(screen.queryByText(UNDO)).toBeNull();
    });

    it("a plan above the paid one: it starts and is charged today, and the unused time isn't credited", () => {
      render(<PlanPicker {...waiting("pro")} />);
      choose(/Agency/);
      expect(screen.getByText("This plan starts, and is charged, today. The unused time on Pro is not credited.")).toBeTruthy();
      expect(screen.queryByText(LATER)).toBeNull();
    });

    it("locked: the plans at or below the paid one can't be picked, with the reason; a higher one can", () => {
      render(<PlanPicker {...waiting("pro", true)} />);
      const radio = (name: RegExp) => screen.getByRole("radio", { name }) as HTMLInputElement;
      expect(screen.getByText("Your plan changes to Starter on January 15, 2027. You can choose another plan then.")).toBeTruthy();
      expect(screen.queryByText(/Choosing another plan replaces that change/)).toBeNull();
      expect(radio(/Pro/).disabled).toBe(true);
      expect(radio(/Agency/).disabled).toBe(false);
      choose(/Agency/);
      expect((screen.getByRole("button", { name: /^Continue/ }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("the waiting plan itself: nothing new is promised", () => {
      render(<PlanPicker {...waiting("agency")} />);
      choose(/Starter/);
      expect(screen.queryByText(LATER)).toBeNull();
      expect(screen.queryByText(/starts, and is charged/)).toBeNull();
      expect(screen.getByText(/^Your plan changes to Starter on January 15, 2027/)).toBeTruthy();
    });
  });

  it("a lower plan on a test charge says the change is immediate, never that the old plan is kept", () => {
    render(<PlanPicker {...props({ current: { plan: "pro", interval: "year" }, billingShopName: "Dev Test", change: change({ test: true }) })} />);
    choose(/Starter/);
    expect(screen.getByText("This is a test charge, so your plan changes as soon as you approve it.")).toBeTruthy();
    expect(screen.queryByText(/Until then you keep/)).toBeNull();
  });

  it("a card plan moving to Shopify is not told its lower choice waits: the first charge starts on approval", () => {
    render(<PlanPicker {...props({ current: { plan: "pro", interval: "year" }, move: { founding: false } })} />);
    choose(/Starter/);
    expect(screen.queryByText(/Until then you keep/)).toBeNull();
  });

  it("a waiting change, a remainder and a move from card each say what happens", () => {
    const { unmount } = render(<PlanPicker {...props({ current: { plan: "pro", interval: "month" }, changesTo: { plan: "starter", date: "January 15, 2027" } })} />);
    expect(screen.getByText("Your plan changes to Starter on January 15, 2027. Choosing another plan replaces that change.")).toBeTruthy();
    unmount();
    // Several stores and none chosen yet: the store is picked below, so the line names none.
    const two = [
      { shopDomain: "one.myshopify.com", shopName: "One", needsReinstall: false },
      { shopDomain: "two.myshopify.com", shopName: "Two", needsReinstall: false },
    ];
    const r = render(<PlanPicker {...props({ remainderUntil: "January 15, 2027", stores: two })} />);
    expect(screen.getByText("Your current plan runs until January 15, 2027. A new plan starts, and is charged, today.")).toBeTruthy();
    r.unmount();
    render(<PlanPicker {...props({ move: { founding: true }, preselect: { plan: "agency", interval: "year" } })} />);
    expect(screen.getByText("Your card plan then ends at the end of its period.")).toBeTruthy();
    expect(screen.getByText("Your founding discount does not carry over.")).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Agency/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: "Annual" }) as HTMLInputElement).checked).toBe(true);
  });

  it("an account on a remainder with an installed store is told its plan runs to the end and a new one is charged today", () => {
    // One installed store (after an uninstall of another, or no billing store any more).
    const { unmount } = render(<PlanPicker {...props({ current: { plan: "pro", interval: "month" }, remainderUntil: "January 15, 2027" })} />);
    expect(screen.getByText("Your plan runs until January 15, 2027. A new plan in Dev Test starts, and is charged, today.")).toBeTruthy();
    expect(screen.queryByText("You'll be billed through Shopify in Dev Test.")).toBeNull();
    expect(screen.queryByText(/A new plan starts, and is charged, today/)).toBeNull();
    unmount();
    // After a cancel the remainder's own store takes the new plan: never "Billed through" as if it were still billing.
    render(<PlanPicker {...props({ current: { plan: "pro", interval: "month" }, remainderUntil: "January 15, 2027", billingShopName: "Dev Test" })} />);
    expect(screen.getByText("Your plan runs until January 15, 2027. A new plan in Dev Test starts, and is charged, today.")).toBeTruthy();
    expect(screen.queryByText("Billed through Shopify in Dev Test")).toBeNull();
  });

  it("posts the move flag and shows a kept result", async () => {
    render(<PlanPicker {...props({ move: { founding: false }, preselect: { plan: "pro", interval: "month" } })} />);
    expect(screen.queryByText("Your founding discount does not carry over.")).toBeNull();
    choosePlan.mockResolvedValueOnce({ kept: "pro", message: "Your plan stays Pro." });
    const fd = await submit();
    expect(fd.get("move")).toBe("on");
    expect(fd.get("interval")).toBe("month");
    expect(screen.getByRole("status").textContent).toBe("Your plan stays Pro.");
  });

  it("the serialized props contain no shpat_, no gid:// and no confirmation URL", () => {
    const p = props({
      current: { plan: "pro", interval: "month" },
      billingShopName: "Dev Test",
      changesTo: { plan: "starter", date: "January 15, 2027" },
      pauseWarning: { count: 2, date: null },
    });
    const json = JSON.stringify(p);
    expect(json).not.toContain("shpat_");
    expect(json).not.toContain("gid://");
    expect(json).not.toMatch(/confirm|charges\//i);
    const { container } = render(<PlanPicker {...p} />);
    expect(container.innerHTML).not.toMatch(/shpat_|gid:\/\/|charges\//);
  });

  describe("a development store on a test charge", () => {
    const LINE = "Test charge: this development store is not billed. It covers this store only.";
    const dev = { shopDomain: "dev-test.myshopify.com", shopName: "Dev Test", needsReinstall: false };
    const real = { shopDomain: "real.myshopify.com", shopName: "Real", needsReinstall: false };

    it("says what the test charge covers", () => {
      render(<PlanPicker {...props({ billingShopName: "Dev Test", change: change({ test: true }) })} />);
      expect(screen.getByText(LINE)).toBeTruthy();
    });

    it("beside a card plan: the store's test plan is current, and the card plan is never said to end", async () => {
      render(<PlanPicker {...props({ current: { plan: "starter", interval: "month" }, move: { founding: true }, pauseWarning: { count: 2, date: null }, change: change({ live: { plan: "agency", interval: "month" }, test: true }) })} />);
      expect(screen.getByRole("radio", { name: /Agency/ }).closest("label")!.textContent).toContain("Current");
      expect(screen.getByText("Billed through Shopify in Dev Test")).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/card plan then ends|founding discount|will pause/);
      choosePlan.mockResolvedValue({ kept: "agency", message: "ok" });
      expect((await submit()).get("move")).toBe("on");
    });

    it("with another store to bill, its line and plan show only while it is the store picked", () => {
      render(<PlanPicker {...props({ stores: [real, { ...dev, change: change({ live: { plan: "pro", interval: "month" }, test: true }) }] })} />);
      expect(screen.queryByText(LINE)).toBeNull();
      expect(screen.queryByText("Current")).toBeNull();
      fireEvent.change(screen.getByRole("combobox"), { target: { value: dev.shopDomain } });
      expect(screen.getByText(LINE)).toBeTruthy();
      expect(screen.getByRole("radio", { name: /Pro/ }).closest("label")!.textContent).toContain("Current");
    });
  });
});
