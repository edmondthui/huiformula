import { describe, expect, it } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { siteSitemapUrls } from "@/lib/crawl/sitemap-urls";

function fakeFetch(routes: Record<string, string | { status: number; location?: string; body?: string }>): FetchLike {
  return async (url) => {
    const r = routes[url];
    if (r === undefined) return new Response("not found", { status: 404 });
    if (typeof r === "string") return new Response(r, { status: 200 });
    return new Response(r.body ?? "", { status: r.status, headers: r.location ? { location: r.location } : {} });
  };
}
const urlset = (...locs: string[]) =>
  `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>`;

describe("siteSitemapUrls", () => {
  it("uses Sitemap lines from robots.txt", async () => {
    const fetchImpl = fakeFetch({
      "https://example.com/robots.txt": "User-agent: *\nSitemap: https://example.com/sm.xml\n",
      "https://example.com/sm.xml": urlset("https://example.com/a", "https://example.com/b", "https://example.com/c"),
    });
    expect(await siteSitemapUrls("https://example.com", { fetchImpl })).toEqual([
      "https://example.com/a",
      "https://example.com/b",
      "https://example.com/c",
    ]);
  });

  it("falls back to /sitemap.xml and follows an index one level", async () => {
    const fetchImpl = fakeFetch({
      "https://example.com/sitemap.xml": `<sitemapindex><sitemap><loc>https://example.com/p.xml</loc></sitemap></sitemapindex>`,
      "https://example.com/p.xml": urlset("https://example.com/x", "https://example.com/y"),
    });
    expect(await siteSitemapUrls("https://example.com", { fetchImpl })).toEqual(["https://example.com/x", "https://example.com/y"]);
  });

  it("drops other hosts and caps at max", async () => {
    const fetchImpl = fakeFetch({
      "https://example.com/sitemap.xml": urlset("https://other.com/z", "https://example.com/1", "https://example.com/2", "https://example.com/3"),
    });
    expect(await siteSitemapUrls("https://example.com", { fetchImpl, max: 2 })).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("follows a same-site redirect for the sitemap", async () => {
    const fetchImpl = fakeFetch({
      "https://example.com/sitemap.xml": { status: 301, location: "/real.xml" },
      "https://example.com/real.xml": urlset("https://example.com/r"),
    });
    expect(await siteSitemapUrls("https://example.com", { fetchImpl })).toEqual(["https://example.com/r"]);
  });

  it("returns [] when robots and sitemap fetches fail", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error("boom");
    };
    expect(await siteSitemapUrls("https://example.com", { fetchImpl })).toEqual([]);
  });

  it("returns [] for an invalid site URL", async () => {
    expect(await siteSitemapUrls("not a url", { fetchImpl: fakeFetch({}) })).toEqual([]);
  });
});
