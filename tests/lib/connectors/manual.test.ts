import { describe, expect, it, vi } from "vitest";
import { manualConnector } from "@/lib/connectors/manual";
import { ConnectorError } from "@/lib/connectors/types";
import { CHANGE_TYPES, siteTarget } from "@/lib/queue/types";

const PAGE = '<html><head><title>Hi</title></head><body><p>x</p></body></html>';

describe("manualConnector", () => {
  it("supports every type and has no write", () => {
    const c = manualConnector(async () => null);
    expect(c.platform).toBe("manual");
    expect(CHANGE_TYPES.every((type) => c.supports(type))).toBe(true);
    expect(c.write).toBeUndefined();
  });

  it("resolves to an unmapped target", async () => {
    const c = manualConnector(async () => null);
    expect(await c.resolve("https://x.com/a")).toEqual({
      url: "https://x.com/a",
      objectType: null,
      objectId: null,
    });
  });

  it("reads page fields through the injected fetcher", async () => {
    const fetchPage = vi.fn(async () => PAGE);
    const c = manualConnector(fetchPage);
    expect(await c.read("seo_title", { url: "https://x.com/a", objectType: null, objectId: null })).toEqual({
      ok: true,
      value: "Hi",
    });
    expect(fetchPage).toHaveBeenCalledWith("https://x.com/a");
  });

  it("fetches /robots.txt and /llms.txt at the site root", async () => {
    const fetchPage = vi.fn(async (url: string) => (url.endsWith("/robots.txt") ? "User-agent: *\n" : null));
    const c = manualConnector(fetchPage);
    const target = siteTarget("https://x.com/blog/a");
    expect(await c.read("robots_txt", target)).toEqual({ ok: true, value: "User-agent: *\n" });
    expect(await c.read("llms_txt", target)).toEqual({ ok: true, value: null });
    expect(fetchPage).toHaveBeenCalledWith("https://x.com/robots.txt");
    expect(fetchPage).toHaveBeenCalledWith("https://x.com/llms.txt");
  });

  it("reports an unloadable page as a transient failure", async () => {
    const c = manualConnector(async () => null);
    const r = await c.read("seo_title", { url: "https://x.com/a", objectType: null, objectId: null });
    expect(r).toMatchObject({ ok: false, transient: true });
  });

  it("maps a thrown fetch to a transient failure", async () => {
    const c = manualConnector(async () => {
      throw new Error("boom");
    });
    expect(await c.read("robots_txt", siteTarget("https://x.com/"))).toMatchObject({ ok: false, transient: true });
  });

  it("says unreadable types need Mark as done, without fetching", async () => {
    const fetchPage = vi.fn(async () => PAGE);
    const c = manualConnector(fetchPage);
    const r = await c.read("excerpt", { url: "https://x.com/a", objectType: null, objectId: null });
    expect(r).toMatchObject({ ok: false, transient: false });
    expect(r.ok === false && r.reason).toMatch(/Mark as done/);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("ConnectorError carries transient and authFailed flags", () => {
    const e = new ConnectorError("nope", { transient: true });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("ConnectorError");
    expect(e.transient).toBe(true);
    expect(e.authFailed).toBe(false);
  });
});
