import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConnectionSummary } from "@/lib/connectors/connections";
import type { ChangeType } from "@/lib/queue/types";

const connectWp = vi.hoisted(() => vi.fn(async (): Promise<{ error?: string; wpUrl?: string; wpUser?: string }> => ({})));
const startWpConnect = vi.hoisted(() => vi.fn(async (): Promise<{ error?: string; wpUrl?: string }> => ({})));
vi.mock("@/app/(app)/sites/[siteId]/settings/actions", () => ({
  connectWp,
  startWpConnect,
  disconnectWp: vi.fn(),
  saveAutoTypes: vi.fn(),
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
const connected = (over: Partial<ConnectionSummary> = {}): ConnectionSummary => ({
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
