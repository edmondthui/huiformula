import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddSiteState } from "@/app/(app)/dashboard/actions";

const addSite = vi.hoisted(() => vi.fn<(prev: AddSiteState, f: FormData) => Promise<AddSiteState>>());
vi.mock("@/app/(app)/dashboard/actions", () => ({ addSite }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard" }));

import { AddSiteForm } from "@/components/dashboard/add-site-form";
import { AddSiteButton } from "@/components/dashboard/add-site-button";

beforeEach(() => addSite.mockReset());

/** Types an address, submits, and waits for the action's state to land. */
async function submit(state: AddSiteState, url = "example.com") {
  addSite.mockResolvedValueOnce(state);
  fireEvent.change(screen.getByLabelText("Add a site"), { target: { value: url } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add and audit" }));
  });
}

describe("AddSiteForm", () => {
  it("shows each refusal under the field and keeps the typed address", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "site_limit", limit: 10, billedBy: "stripe" } });
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 10 sites. Upgrade to add more.");
    expect(screen.getByRole("link", { name: "Upgrade to add more" }).getAttribute("href")).toBe("/dashboard/billing");
    expect((screen.getByLabelText("Add a site") as HTMLInputElement).value).toBe("example.com");
    expect(addSite.mock.calls[0]![1].get("url")).toBe("example.com");

    await submit({ notice: { reason: "site_limit", limit: 1, billedBy: "stripe" } });
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 1 site. Upgrade to add more.");
    await submit({ notice: { reason: "no_plan", destination: { route: "stripe", href: "/pricing" } } });
    expect(screen.getByRole("alert").textContent).toBe("Adding sites needs a plan. Choose a plan.");
    await submit({ notice: { reason: "invalid_url" } });
    expect(screen.getByRole("alert").textContent).toBe("That doesn't look like a website address. Try something like yourdomain.com.");
    await submit({ notice: { reason: "already_added", siteId: "s9" } });
    expect(screen.getByRole("link", { name: "Open it" }).getAttribute("href")).toBe("/sites/s9");
  });

  it("shows the Shopify Agency limit message with the support address", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "site_limit", limit: 10, billedBy: "shopify" } });
    expect(screen.getByRole("alert").textContent).toBe(
      "Your Agency plan is billed through Shopify and covers 10 sites. Pause or remove a site to add another. Need more than 10? Email hello@huiformula.com.",
    );
    expect(screen.getByRole("link", { name: "hello@huiformula.com" }).getAttribute("href")).toBe("mailto:hello@huiformula.com");
    expect(screen.queryByRole("link", { name: /upgrade/i })).toBeNull();
  });

  it("a plan that is only a test charge says it covers that store only, with no upgrade link", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "site_limit", limit: 1, billedBy: "shopify", testCharge: true, destination: { route: "shopify", href: "/dashboard/billing/plan" } } });
    expect(screen.getByRole("alert").textContent).toBe("Your plan is a test charge on a development store, so it covers that store only. Choose a paid plan to add other sites.");
    expect(screen.queryByRole("link", { name: /upgrade/i })).toBeNull();
  });

  it("the upgrade link goes to the plan picker", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "site_limit", limit: 5, billedBy: "shopify", destination: { route: "shopify", href: "/dashboard/billing/plan" } } });
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 5 sites. Upgrade to add more.");
    expect(screen.getByRole("link", { name: "Upgrade to add more" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    // A card plan beside a Shopify plan: still HUI's picker, never the card plan's controls.
    await submit({ notice: { reason: "site_limit", limit: 1, billedBy: "stripe", destination: { route: "shopify", href: "/dashboard/billing/plan" } } });
    expect(screen.getByRole("link", { name: "Upgrade to add more" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 1 site. Upgrade to add more.");
  });

  it("no_plan: a Shopify-route account's link goes to the picker, anyone else's to /pricing", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "no_plan", destination: { route: "shopify", href: "/dashboard/billing/plan" } } });
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    await submit({ notice: { reason: "no_plan", destination: { route: "stripe", href: "/pricing" } } });
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/pricing");
  });

  it("confirm_extra_site shows the price and a form that resubmits the url with confirmExtraSite=1", async () => {
    const { container } = render(<AddSiteForm />);
    await submit({ notice: { reason: "confirm_extra_site", url: "eleven.com" } }, "eleven.com");
    expect(screen.getByRole("alert").textContent).toBe("Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?");
    const confirmForm = screen.getByRole("button", { name: "Add it" }).closest("form")!;
    expect((confirmForm.querySelector('input[name="url"]') as HTMLInputElement).value).toBe("eleven.com");
    expect((confirmForm.querySelector('input[name="confirmExtraSite"]') as HTMLInputElement).value).toBe("1");
    expect(container.querySelectorAll("form")).toHaveLength(2);
  });

  it("confirm_extra_site without a url says to enter the site again", async () => {
    render(<AddSiteForm />);
    await submit({ notice: { reason: "confirm_extra_site" } });
    expect(screen.queryByRole("button", { name: "Add it" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Adding this site costs $19/mo ($190/yr on annual), prorated. Add it? Enter the site again to confirm.");
  });
});

describe("AddSiteButton", () => {
  it("opens the form in a dialog on click, fresh each time", () => {
    const showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) { this.removeAttribute("open"); };
    render(<AddSiteButton>Add a site</AddSiteButton>);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add a site" }));
    expect(showModal).toHaveBeenCalledOnce();
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "typed.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Add a site" }));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
  });
});
