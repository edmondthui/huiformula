import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { aiCredentials, connections, siteSettings, siteWritingProfiles, sites } from "@/lib/db/schema";
import type { OwnedSite } from "@/lib/dashboard/owned-site";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  site: null as OwnedSite | null,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/daily/view", () => ({
  buildSiteView: async () => ({
    siteId: state.site!.id, url: state.site!.url, domain: state.site!.domain, dailyEnabled: false, latestReadout: null,
    scoreTrend: [], missedRun: null, gsc: { state: "connect", property: null, googleEmail: null },
  }),
}));
vi.mock("@/lib/gsc/properties", () => ({ listVerifiedProperties: async () => [] }));
vi.mock("@/app/(app)/sites/[siteId]/actions", () => ({ selectGscProperty: async () => {} }));
vi.mock("@/app/(app)/sites/[siteId]/settings/actions", () => ({ connectWp: vi.fn(), startWpConnect: vi.fn(), disconnectWp: vi.fn(), saveAutoTypes: vi.fn(), saveWritingSettings: vi.fn(), saveVoiceStory: vi.fn(), rebuildVoice: vi.fn(), removeSite: vi.fn() }));

import { LOCKED_COPY } from "@/components/site/locked-tab";
import { SettingsContent } from "@/components/site/settings-content";

const PASSWORD = "abcd EFGH 1234 ijkl MNOP 5678";
const API_KEY = "sk-ant-secret-key-0000-9876";
let db: Db;
let secretEnc: string;

const page = async (query: Record<string, string> = {}) =>
  render(await SettingsContent({ params: Promise.resolve({ siteId: state.site!.id }), searchParams: Promise.resolve(query) }));
const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  state.site = { id: s.id, domain: s.domain, url: s.url, timezone: "UTC", dailyHour: 5, dailyEnabled: false, pausedAt: null };
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  secretEnc = encryptSecret(PASSWORD);
});

async function connect(over: Partial<typeof connections.$inferInsert> = {}) {
  await db.insert(connections).values({
    siteId: state.site!.id, platform: "wordpress", status: "active", wpUrl: "https://shop.example", wpUser: "hui",
    secretEnc, pluginVersion: "1.1.0", seoPlugin: "yoast", capabilities: ["seo_title", "excerpt", "noindex", "llms_txt", "site_tagline"],
    lastCheckedAt: new Date("2026-12-14T09:00:00Z"), ...over,
  });
}

describe("Settings tab", () => {
  it("sections in order: Site, Connection, AI key, Automatic fixes, Search Console, Remove site", async () => {
    await page();
    expect(headings()).toEqual(["Site", "Connection", "AI key", "Automatic fixes", "Writing", "Voice and story", "Remove site"]);
    expect((screen.getByRole("button", { name: "Remove this site" }) as HTMLButtonElement).disabled).toBe(true);
    const sections = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    expect(sections).toEqual(["Connection", "AI key", "Automatic fixes", "Writing", "Voice and story", "Search Console", "Remove site"]);
  });

  it("shows the writing settings with the stored values, the detected language and the voice files", async () => {
    await db.update(sites).set({ interviewsEnabled: false, articlePublishStatus: "publish" }).where(eq(sites.id, state.site!.id));
    await db.insert(siteWritingProfiles).values({ siteId: state.site!.id, voice: "warm and plain", story: "Founded 2019" });
    await page();
    expect((screen.getByRole("switch", { name: /Interview me before each article/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("When you approve an article") as HTMLSelectElement).value).toBe("publish");
    expect((screen.getByLabelText("Article language") as HTMLInputElement).placeholder).toBe("en");
    expect((screen.getByLabelText("Voice") as HTMLTextAreaElement).value).toBe("warm and plain");
    expect(screen.getByRole("button", { name: "Rebuild from my site" })).toBeTruthy();
  });

  it("an owner-edited voice has no rebuild button, and a full file shows the notice", async () => {
    await db.insert(siteWritingProfiles).values({ siteId: state.site!.id, ownerEditedAt: new Date(), fullSince: new Date() });
    await page();
    expect(screen.queryByRole("button", { name: "Rebuild from my site" })).toBeNull();
    expect(screen.getByText(/is full/)).toBeTruthy();
  });

  it("a manual site: the connect form, no key, no switches", async () => {
    await page();
    expect(screen.getByText("HUI shows each fix for you to copy into your site.")).toBeTruthy();
    expect(screen.getByText("No AI key yet")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Automatic fixes" })).queryAllByRole("switch")).toHaveLength(0);
  });

  it("never renders the WordPress password, its ciphertext or the AI key", async () => {
    await connect();
    await db.insert(aiCredentials).values({
      accountId: "acct", provider: "anthropic", model: "claude-sonnet-4-5", keyEnc: encryptSecret(API_KEY), keyLast4: "9876", validatedAt: new Date(),
    });
    await db.insert(siteSettings).values({ siteId: state.site!.id, autoTypes: ["seo_title"] });
    const { container } = await page({ wp: "connected" });
    expect(screen.getByText("WordPress is connected.")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText(/9876/)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "SEO title" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("switch", { name: "Search visibility" })).toBeNull();
    const html = container.innerHTML;
    for (const secret of [PASSWORD, secretEnc, API_KEY]) expect(html).not.toContain(secret);
  });

  it("a paused site's notice says switches can still be turned off", async () => {
    await connect();
    await db.insert(siteSettings).values({ siteId: state.site!.id, autoTypes: ["seo_title"] });
    state.site = { ...state.site!, pausedAt: new Date("2026-12-14T09:00:00Z") };
    await page();
    const notice = screen.getByText(/^Paused: over your plan's site limit\. /);
    expect(notice.textContent).toBe(
      "Paused: over your plan's site limit. Automatic fixes and proposals don't run, and you can't connect WordPress or turn automatic fixes on, until your plan allows this site again. You can still turn automatic fixes off or disconnect.",
    );
    expect(screen.getByRole("switch", { name: "SEO title" })).toBeTruthy();
  });

  it("a broken connection gets no switches", async () => {
    await connect({ status: "error", lastError: "WordPress didn't accept that username and application password." });
    await page();
    expect(within(screen.getByRole("region", { name: "Automatic fixes" })).queryAllByRole("switch")).toHaveLength(0);
    expect(screen.getByText("WordPress didn't accept that username and application password.")).toBeTruthy();
  });

  it("a non-beta owner sees the locked copy in place of the new sections", async () => {
    await connect();
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await page({ wp: "connected" });
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.queryByText("WordPress is connected.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.queryByText("No AI key yet")).toBeNull();
  });
});
