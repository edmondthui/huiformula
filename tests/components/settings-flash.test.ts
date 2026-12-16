import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/sites/[siteId]/actions", () => ({ selectGscProperty: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ db: {} }));

import { settingsFlash } from "@/components/site/settings-content";
import { EXPIRED_MESSAGE } from "@/lib/connectors/wp-authorize";

describe("settingsFlash (one-click connect results)", () => {
  it("names a declined approval and shows the callback's error, or a generic one", () => {
    expect(settingsFlash({ wp: "rejected" })).toEqual({ text: "You didn't approve HUI in WordPress, so nothing was connected.", error: true });
    expect(settingsFlash({ wp: "failed" }, "That WordPress user can't edit posts and pages.")).toEqual({ text: "That WordPress user can't edit posts and pages.", error: true });
    expect(settingsFlash({ wp: "failed" })).toEqual({ text: "HUI couldn't connect to WordPress. Try again.", error: true });
    expect(settingsFlash({ wp: "expired" })).toEqual({ text: EXPIRED_MESSAGE, error: true });
    expect(settingsFlash({ wp: "connected" })).toEqual({ text: "WordPress is connected." });
  });
});

describe("settingsFlash (paused site)", () => {
  it("a refused switch save says switches can be turned off, not on", () => {
    expect(settingsFlash({ auto: "paused" })).toEqual({
      text: "Paused: over your plan's site limit. You can turn automatic fixes off, but not on, until your plan allows this site again.",
      error: true,
    });
  });
});

describe("settingsFlash (writing, voice and story)", () => {
  it("names each result", () => {
    expect(settingsFlash({ writing: "saved" })?.error).toBeUndefined();
    expect(settingsFlash({ writing: "invalid" })?.error).toBe(true);
    expect(settingsFlash({ voice: "rebuilding" })?.error).toBeUndefined();
    for (const v of ["busy", "edited", "paused", "no_key", "failed", "invalid"]) expect(settingsFlash({ voice: v })?.error).toBe(true);
    expect(settingsFlash({ voice: "nope" })).toBeNull();
  });
});

describe("settingsFlash (Shopify)", () => {
  it("fixed copy per ?shopify= result, also without a paid plan", async () => {
    const { shopifyFlash } = await import("@/components/site/settings-content");
    expect(settingsFlash({ shopify: "connected" })).toEqual({ text: "Your Shopify store is connected." });
    expect(shopifyFlash({ shopify: "disconnected" })?.text).toMatch(/^Shopify is disconnected\. .*remove it under Apps in your Shopify admin\.$/);
    expect(shopifyFlash({ shopify: "checked" })).toEqual({ text: "HUI checked your Shopify store." });
    expect(shopifyFlash({ shopify: "<script>" })).toBeNull();
  });
});
