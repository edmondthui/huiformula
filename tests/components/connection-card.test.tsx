import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConnectionSummary, ShopifySummary, WordPressSummary } from "@/lib/connectors/connections";
import type { ChangeType } from "@/lib/queue/types";

const connectWp = vi.hoisted(() => vi.fn(async (): Promise<{ error?: string; wpUrl?: string; wpUser?: string }> => ({})));
const startWpConnect = vi.hoisted(() => vi.fn(async (): Promise<{ error?: string; wpUrl?: string }> => ({})));
const saveStorefrontPassword = vi.hoisted(() => vi.fn(async (): Promise<{ error?: string; saved?: boolean }> => ({})));
vi.mock("@/app/(app)/sites/[siteId]/settings/actions", () => ({
  connectWp,
  startWpConnect,
  disconnectWp: vi.fn(),
  disconnectShopifyAction: vi.fn(),
  checkShopifyAction: vi.fn(),
  saveAutoTypes: vi.fn(),
  saveStorefrontPassword,
}));

import { AiKeySummary } from "@/components/site/ai-key-summary";
import { AutoSwitches, AUTO_LINE } from "@/components/site/auto-switches";
import { ConnectionCard } from "@/components/site/connection-card";

const PASSWORD = "abcd EFGH 1234 ijkl MNOP 5678";
const ALL: ChangeType[] = [
  "image_alt", "broken_link_fix", "content_edit", "faq_section", "summary_block", "internal_link", "excerpt", "post_terms",
  "seo_title", "meta_description", "canonical", "noindex", "schema_jsonld", "slug_change",
  "redirect", "robots_txt", "llms_txt", "site_tagline", "seo_template",
];
const connected = (over: Partial<WordPressSummary> = {}): WordPressSummary => ({
  platform: "wordpress", status: "active", wpUrl: "https://shop.example", wpUser: "hui",
  pluginInstalled: true, pluginVersion: "1.1.0", seoPlugin: "yoast", capabilities: ALL,
  lastCheckedAt: new Date("2026-12-14T09:00:00Z"), lastError: null, note: null,
  ...over,
});
/** The one-click address field is first; the manual form's (inside "instead") second. */
const addressFields = () => screen.getAllByLabelText("WordPress address") as HTMLInputElement[];
const card = (summary: ConnectionSummary | null) =>
  render(<ConnectionCard siteId="s1" siteUrl="https://shop.example/" summary={summary} />);

describe("ConnectionCard", () => {
  it("manual: the copy-it-yourself line, the WordPress form and the plugin download", () => {
    card(null);
    expect(screen.getByText("HUI shows each fix for you to copy into your site.")).toBeTruthy();
    expect(addressFields().map((f) => f.defaultValue)).toEqual(["https://shop.example/", "https://shop.example/"]);
    expect(screen.getByText(/click Approve/)).toBeTruthy();
    expect(screen.getByText("Connect with an Application Password instead")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect with password" })).toBeTruthy();
    expect((screen.getByLabelText("Username") as HTMLInputElement).defaultValue).toBe("");
    const pw = screen.getByLabelText("Application Password") as HTMLInputElement;
    expect(pw.type).toBe("password");
    expect(pw.autocomplete).toBe("new-password");
    expect(pw.defaultValue).toBe("");
    expect(pw.maxLength).toBe(200);
    expect(screen.getByText("Create one in WordPress under Users → Profile → Application Passwords.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /HUI Connector plugin/ }).getAttribute("href")).toBe("/downloads/hui-connector.zip");
    expect(screen.getByRole("button", { name: "Connect WordPress" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("after a refusal the address and username come back as typed; the password field stays empty", async () => {
    connectWp.mockResolvedValueOnce({ error: "WordPress didn't accept that username and application password.", wpUrl: "https://www.shop.example", wpUser: "edmond" });
    card(null);
    fireEvent.change(addressFields()[1], { target: { value: "https://www.shop.example" } });
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "edmond" } });
    fireEvent.change(screen.getByLabelText("Application Password"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Connect with password" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/didn't accept/));
    expect(addressFields()[1].defaultValue).toBe("https://www.shop.example");
    expect((screen.getByLabelText("Username") as HTMLInputElement).defaultValue).toBe("edmond");
    expect((screen.getByLabelText("Application Password") as HTMLInputElement).defaultValue).toBe("");
    expect(document.body.innerHTML).not.toContain(PASSWORD);
  });

  it("one-click: a refusal shows its message and keeps the typed address", async () => {
    startWpConnect.mockResolvedValueOnce({ error: "This WordPress site has Application Passwords turned off.", wpUrl: "shop.example" });
    card(null);
    fireEvent.change(addressFields()[0], { target: { value: "shop.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect WordPress" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/turned off/));
    expect(addressFields()[0].defaultValue).toBe("shop.example");
    expect(connectWp).not.toHaveBeenCalled();
  });

  it("the plugin download line names every fix type that needs the plugin", () => {
    card(null);
    const line = screen.getByRole("link", { name: /HUI Connector plugin/ }).parentElement!.textContent!;
    for (const word of ["SEO titles", "descriptions", "canonicals", "search visibility", "structured data", "redirects", "URL changes", "robots.txt", "llms.txt", "title templates"]) {
      expect(line).toContain(word);
    }
  });

  it("a disconnected connection shows the form again", () => {
    card(connected({ status: "disconnected", capabilities: [] }));
    expect(screen.getByText("HUI shows each fix for you to copy into your site.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect WordPress" })).toBeTruthy();
  });

  it("connected: status, user, SEO plugin, plugin version, grouped fix types, last check, Disconnect", () => {
    const { container } = card(connected());
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("hui")).toBeTruthy();
    expect(screen.getByText("Yoast SEO")).toBeTruthy();
    expect(screen.getByText("1.1.0")).toBeTruthy();
    const pages = within(screen.getByRole("list", { name: "Pages" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(pages).toContain("SEO title");
    expect(pages).toContain("URL change");
    expect(pages).not.toContain("Redirect");
    const site = within(screen.getByRole("list", { name: "Whole site" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(site).toEqual(["Redirect", "robots.txt", "llms.txt", "Site tagline", "Title template"]);
    expect(screen.getByText(/Dec 14, 2026/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByLabelText("Application Password")).toBeNull();
    expect(container.innerHTML).not.toContain(PASSWORD);
  });

  it("notes: plugin missing, plugin outdated, not an Administrator", () => {
    const { unmount } = card(connected({ pluginInstalled: false, pluginVersion: null, seoPlugin: null, capabilities: ["excerpt", "site_tagline"] }));
    expect(screen.getByText(/Install the HUI Connector plugin/)).toBeTruthy();
    expect(screen.getByText("Not installed")).toBeTruthy();
    unmount();
    const note = "Update the HUI Connector plugin to let HUI change robots.txt, llms.txt, redirects and title templates.";
    const r2 = card(connected({ pluginVersion: "1.0.0", note, capabilities: ["excerpt", "seo_title"] }));
    expect(screen.getByText(note)).toBeTruthy();
    r2.unmount();
    card(connected({ capabilities: ["excerpt", "seo_title", "redirect"] }));
    expect(screen.getByText(/isn't an Administrator/)).toBeTruthy();
  });

  it("an Administrator connection is allowed, with a note recommending a dedicated Editor-role user", () => {
    card(connected());
    expect(screen.getByText(/is an Administrator.*dedicated Editor-role user/)).toBeTruthy();
    expect(screen.queryByText(/isn't an Administrator/)).toBeNull();
  });

  it("a broken connection shows its error and lets the owner connect again or disconnect", () => {
    card(connected({ status: "error", lastError: "WordPress didn't accept that username and application password." }));
    expect(screen.getByText("WordPress didn't accept that username and application password.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect WordPress" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });
});

describe("ConnectionCard (Shopify)", () => {
  const LISTING = "https://apps.shopify.com/hui";
  const PICKER = "/dashboard/billing/plan";
  const BILLING: ShopifySummary["plan"] = { state: "billing", tier: "pro", interval: "month", billingShopName: "HUI Dev Test", test: false };
  const BILLING_NOTE =
    "This store carries your HUI plan. Disconnecting it ends the plan for your other sites until you connect it again. To stop paying, cancel the plan on the Billing page. If you remove HUI from the store in Shopify, your plan stays until the end of the cycle you paid for.";
  const SHOPIFY_TYPES: ChangeType[] = ["seo_title", "meta_description", "content_edit", "broken_link_fix", "internal_link", "image_alt"];
  const store = (over: Partial<ShopifySummary> = {}): ShopifySummary => ({
    platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", shopName: "HUI Dev Test",
    capabilities: SHOPIFY_TYPES, lastCheckedAt: new Date("2026-12-14T09:00:00Z"), lastError: null, note: null,
    plan: BILLING,
    ...over,
  });

  it("an unconnected site shows the App Store link and no store address field", () => {
    vi.stubEnv("SHOPIFY_APP_LISTING_URL", LISTING);
    card(null);
    expect(
      screen.getByText(
        "Run a Shopify store? Install HUI from the Shopify App Store. Shopify asks you to approve it, then brings you back here. Nothing changes in your store until you approve it.",
      ),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Install HUI from the Shopify App Store" });
    expect(link.getAttribute("href")).toBe(LISTING);
    expect(link.getAttribute("target")).toBeNull();
    expect(screen.queryByLabelText(/store/i)).toBeNull();
    expect(screen.queryByPlaceholderText(/myshopify/i)).toBeNull();
    // The WordPress form is still there.
    expect(screen.getByRole("button", { name: "Connect WordPress" })).toBeTruthy();
    vi.unstubAllEnvs();
  });

  it("shows the not-available line when the listing URL is unset", () => {
    vi.stubEnv("SHOPIFY_APP_LISTING_URL", "");
    card(null);
    expect(screen.getByText("HUI for Shopify isn't in the Shopify App Store yet.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Install HUI from the Shopify App Store" })).toBeNull();
    vi.unstubAllEnvs();
  });

  it("a live WordPress connection shows no Shopify block", () => {
    vi.stubEnv("SHOPIFY_APP_LISTING_URL", LISTING);
    card(connected());
    expect(screen.queryByRole("link", { name: "Install HUI from the Shopify App Store" })).toBeNull();
    vi.unstubAllEnvs();
  });

  it("a connected store shows no token and the four groups", () => {
    const { container } = card(store());
    expect(screen.getByText("HUI Dev Test")).toBeTruthy();
    expect(screen.getByText("hui-dev-test.myshopify.com")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    for (const group of ["Products", "Collections", "Pages", "Blog posts"]) {
      const items = within(screen.getByRole("list", { name: group })).getAllByRole("listitem").map((li) => li.textContent);
      expect(items).toContain("SEO title");
      expect(items).toContain("Image alt text");
    }
    expect(screen.getByText(/Dec 14, 2026/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    // Never the WordPress form, never a token.
    expect(screen.queryByRole("button", { name: "Connect WordPress" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Install HUI from the Shopify App Store" })).toBeNull();
    expect(container.innerHTML).not.toMatch(/shpat_|shprt_/);
  });

  const planLinks = () => screen.queryAllByRole("link").filter((a) => /plan/i.test(a.textContent ?? ""));

  it("the billing store shows its plan, billed through Shopify, and Change plan to the picker", () => {
    const { container } = card(store());
    expect(screen.getByText("Pro plan, billed through Shopify")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Change plan" });
    expect(link.getAttribute("href")).toBe(PICKER);
    expect(link.getAttribute("target")).toBeNull();
    expect(planLinks()).toHaveLength(1);
    expect(screen.queryByText("Test charge: this development store is not billed. It covers this store only.")).toBeNull();
    // No price, no Stripe or /pricing link, no Shopify-hosted plan page.
    expect(container.textContent).not.toMatch(/\$\d/);
    for (const a of screen.getAllByRole("link")) expect(a.getAttribute("href")).not.toMatch(/stripe|^\/pricing|admin\.shopify\.com/);
  });

  it("a test charge shows the test marker beside the plan line", () => {
    card(store({ plan: { ...BILLING, test: true } }));
    expect(screen.getByText("Pro plan, billed through Shopify")).toBeTruthy();
    expect(screen.getByText("Test charge: this development store is not billed. It covers this store only.")).toBeTruthy();
  });

  it("a test charge beside the account's own plan: changed through the picker only when no other Shopify store bills the account", () => {
    const note = "Disconnecting this store stops HUI from applying fixes to it. Your plan is not affected.";
    const { unmount } = card(store({ plan: { ...BILLING, test: true, besidePlan: "other" } }));
    expect(screen.getByRole("link", { name: "Change plan" }).getAttribute("href")).toMatch(/\?move=1&plan=pro&interval=/);
    expect(screen.getByText(note)).toBeTruthy();
    unmount();
    card(store({ plan: { ...BILLING, test: true, besidePlan: "shopify" } }));
    expect(planLinks()).toEqual([]);
    expect(screen.getByText(note)).toBeTruthy();
  });

  it("a test charge that is the whole plan: the disconnect note says the plan ends, with no paid time", () => {
    card(store({ plan: { ...BILLING, test: true } }));
    expect(screen.getByText("Your HUI plan is this store's test charge. If you disconnect the store or remove HUI from it, the plan ends.")).toBeTruthy();
    expect(screen.queryByText(BILLING_NOTE)).toBeNull();
  });

  it("a covered store shows which store bills the plan and no button", () => {
    card(store({ plan: { state: "covered", tier: "agency", interval: "year", billingShopName: "Other Store", test: false } }));
    expect(screen.getByText("Covered by your Agency plan, billed in Other Store")).toBeTruthy();
    expect(planLinks()).toEqual([]);
    expect(screen.queryByRole("button", { name: /plan/i })).toBeNull();
  });

  it("a card-billed account sees Move your plan to Shopify linking to the picker with its tier preselected", () => {
    card(store({ plan: { state: "move_from_stripe", tier: "pro", interval: "year", billingShopName: null, test: false } }));
    expect(
      screen.getByText("Your Pro plan is billed by card. To apply fixes to this store, move your plan to Shopify. Your card plan then ends at the end of its period."),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Move your plan to Shopify" }).getAttribute("href")).toBe(`${PICKER}?move=1&plan=pro&interval=year`);
    expect(planLinks()).toHaveLength(1);
  });

  it("a beta owner sees no plan line and no plan button", () => {
    card(store({ plan: { state: "not_needed", tier: null, interval: null, billingShopName: null, test: false } }));
    expect(screen.queryByText(/No HUI plan on this store/)).toBeNull();
    expect(planLinks()).toEqual([]);
  });

  it("an account with no plan sees the no-plan line and Choose a plan to the picker", () => {
    card(store({ plan: { state: "none", tier: null, interval: null, billingShopName: null, test: false } }));
    expect(screen.getByText("No HUI plan on this store yet. HUI can't change this store until you choose one.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe(PICKER);
    expect(screen.queryByText(/billed through Shopify/)).toBeNull();
  });

  it("the billing store's disconnect note says what disconnecting and removing the app each do", () => {
    card(store());
    expect(screen.getByText(BILLING_NOTE)).toBeTruthy();
    expect(screen.queryByText(/doesn't remove the app or stop its Shopify charge/)).toBeNull();
  });

  it("while a downgrade waits, the note says the paid plan outlives a disconnect", () => {
    card(store({ plan: { ...BILLING, paidUntil: new Date("2027-01-15T12:00:00Z") } }));
    expect(screen.getByText(/If you disconnect it, your Pro plan still runs until January 15, 2027\. After that your other sites have no plan from this store until you connect it again\./)).toBeTruthy();
    expect(screen.queryByText(/ends the plan for your other sites/)).toBeNull();
    expect(document.body.textContent).not.toContain("\u2014");
  });

  it("a store that doesn't carry the plan gets a note that is true for it, never that disconnecting stops a charge", () => {
    for (const plan of [
      { state: "covered" as const, tier: "pro" as const, interval: "month" as const, billingShopName: "Other Store", test: true },
      { state: "move_from_stripe" as const, tier: "pro" as const, interval: "year" as const, billingShopName: null, test: false },
      { state: "none" as const, tier: null, interval: null, billingShopName: null, test: false },
      // Cancelled: only paid time is left, which a disconnect doesn't end.
      { state: "billing" as const, tier: "pro" as const, interval: "month" as const, billingShopName: "Dev Test", test: false, paidTimeOnly: true },
    ]) {
      const { unmount } = card(store({ plan }));
      expect(screen.getByText("Disconnecting this store stops HUI from applying fixes to it. Your plan is not affected.")).toBeTruthy();
      expect(screen.queryByText(/stop its Shopify charge/)).toBeNull();
      expect(screen.queryByText(BILLING_NOTE)).toBeNull();
      // The test-charge marker is the billing store's only.
      expect(screen.queryByText("Test charge: this development store is not billed. It covers this store only.")).toBeNull();
      unmount();
    }
  });

  it("the serialized card props contain neither shpat_ nor gid://", () => {
    const props = { siteId: "s1", siteUrl: "https://shop.example/", summary: store() };
    expect(JSON.stringify(props)).not.toMatch(/shpat_|gid:\/\//);
    const { container } = card(store());
    expect(container.innerHTML).not.toMatch(/shpat_|gid:\/\//);
  });

  it("a broken store link shows its error and Disconnect, never the WordPress form", () => {
    card(store({ status: "error", lastError: "Shopify didn't accept HUI's access. Open HUI from Apps in your Shopify admin to reconnect." }));
    expect(screen.getByText("Not working")).toBeTruthy();
    expect(screen.getByText("Shopify didn't accept HUI's access. Open HUI from Apps in your Shopify admin to reconnect.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect WordPress" })).toBeNull();
  });

  it("a store without a saved storefront password shows the field; the typed password never stays on the page", async () => {
    saveStorefrontPassword.mockResolvedValueOnce({ error: "That password didn't open the storefront." });
    card(store({ storefrontPasswordSaved: false }));
    const field = screen.getByLabelText("Storefront password") as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.autocomplete).toBe("new-password");
    expect(field.maxLength).toBe(200);
    expect(field.defaultValue).toBe("");
    expect(screen.queryByText("Storefront password saved")).toBeNull();
    fireEvent.change(field, { target: { value: "open sesame 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That password didn't open the storefront."));
    expect((screen.getByLabelText("Storefront password") as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain("open sesame 1");
  });

  it("a saved storefront password shows only that it is saved, and can be removed", async () => {
    saveStorefrontPassword.mockResolvedValueOnce({ saved: false });
    card(store({ storefrontPasswordSaved: true }));
    expect(screen.getByText("Storefront password saved")).toBeTruthy();
    expect(screen.queryByLabelText("Storefront password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getByLabelText("Storefront password")).toBeTruthy());
    expect(screen.queryByText("Storefront password saved")).toBeNull();
  });

  it("after a good password the card says it is saved", async () => {
    saveStorefrontPassword.mockResolvedValueOnce({ saved: true });
    card(store());
    fireEvent.change(screen.getByLabelText("Storefront password"), { target: { value: "open sesame 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(screen.getByText("Storefront password saved")).toBeTruthy());
    expect(document.body.innerHTML).not.toContain("open sesame 1");
  });

  it("shows the removed-from-store message after an uninstall", () => {
    vi.stubEnv("SHOPIFY_APP_LISTING_URL", LISTING);
    card(store({ status: "disconnected", capabilities: [], lastError: "HUI was removed from this Shopify store." }));
    expect(screen.getByText("HUI was removed from this Shopify store.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Install HUI from the Shopify App Store" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe("AutoSwitches", () => {
  it("one switch per supported type, all off by default, always-ask types listed without a switch", () => {
    render(<AutoSwitches siteId="s1" capabilities={ALL} autoTypes={[]} />);
    expect(screen.getByText(AUTO_LINE)).toBeTruthy();
    expect(AUTO_LINE).toBe("When on, HUI applies these fixes without asking and lists them in your daily report. You can undo any of them.");
    const switches = screen.getAllByRole("switch") as HTMLInputElement[];
    expect(switches).toHaveLength(ALL.length - 4);
    expect(switches.every((s) => !s.checked)).toBe(true);
    expect(screen.queryByRole("switch", { name: "Search visibility" })).toBeNull();
    const always = within(screen.getByRole("list", { name: "Always asks you first" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(always).toEqual(["URL change", "Search visibility", "robots.txt", "Title template"]);
  });

  it("shows what is on, and ignores stored types the connection no longer supports", () => {
    render(<AutoSwitches siteId="s1" capabilities={["seo_title", "excerpt"]} autoTypes={["seo_title", "llms_txt"]} />);
    expect((screen.getByRole("switch", { name: "SEO title" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("switch", { name: "Excerpt" }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole("switch", { name: "llms.txt" })).toBeNull();
  });

  it("a manual site gets no switches", () => {
    render(<AutoSwitches siteId="s1" capabilities={[]} autoTypes={["seo_title"]} />);
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Save/ })).toBeNull();
    expect(screen.getByText(/Connect WordPress/)).toBeTruthy();
  });
});

describe("AiKeySummary", () => {
  it("provider, model, mask and a Change link", () => {
    render(<AiKeySummary summary={{ provider: "anthropic", model: "claude-sonnet-4-5", keyMask: "••••1234" }} />);
    expect(screen.getByText("Anthropic")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();
    expect(screen.getByText("••••1234")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change" }).getAttribute("href")).toBe("/account/ai");
  });

  it("no key yet", () => {
    render(<AiKeySummary summary={null} />);
    expect(screen.getByText("No AI key yet")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/account/ai");
  });
});
