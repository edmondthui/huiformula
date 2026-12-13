import { describe, expect, it } from "vitest";
import { crawlSite, type FetchLike } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { extractPage } from "@/lib/crawl/extract";

const O = "https://example.com";
const html = (title: string, links: string[] = []) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1>${links.map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;
const base = { delayMs: 0, concurrency: 1, maxPages: 10 };

function snapshotOf(url: string, title: string, links: string[]): PageSnapshot {
  return extractPage(
    { url, status: 200, redirectChain: [], contentType: "text/html", xRobotsTag: null, html: html(title, links), truncated: false },
    O,
  );
}

type Handler = (headers: Record<string, string>) => Response;
function makeSite(routes: Record<string, Handler>) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, headers: init?.headers ?? {} });
    const h = routes[url];
    return h ? h(init?.headers ?? {}) : new Response("nf", { status: 404, headers: { "content-type": "text/plain" } });
  };
  return { fetchImpl, seen };
}
const page = (title: string, links: string[] = [], extra: Record<string, string> = {}): Handler => () =>
  new Response(html(title, links), { headers: { "content-type": "text/html", ...extra } });
const notModified: Handler = () => new Response(null, { status: 304 });

describe("conditional crawl", () => {
  it("sends If-None-Match / If-Modified-Since only for URLs in previous when conditional", async () => {
    const { fetchImpl, seen } = makeSite({
      [`${O}/`]: page("Home", ["/new"]),
      [`${O}/new`]: page("New"),
    });
    const previous = new Map([[`${O}/`, { etag: '"v1"', lastModified: "Wed, 01 Jan 2025 00:00:00 GMT", snapshot: snapshotOf(`${O}/`, "Home", ["/new"]) }]]);
    await crawlSite(`${O}/`, { ...base, fetchImpl, previous, conditional: true });
    const home = seen.find((r) => r.url === `${O}/`)!;
    expect(home.headers["If-None-Match"]).toBe('"v1"');
    expect(home.headers["If-Modified-Since"]).toBe("Wed, 01 Jan 2025 00:00:00 GMT");
    const fresh = seen.find((r) => r.url === `${O}/new`)!;
    expect(fresh.headers["If-None-Match"]).toBeUndefined();
    expect(fresh.headers["If-Modified-Since"]).toBeUndefined();
  });

  it("304 reuses the previous snapshot and still follows its internal links", async () => {
    const { fetchImpl, seen } = makeSite({
      [`${O}/`]: notModified,
      [`${O}/a`]: page("A"),
    });
    const prevSnap = snapshotOf(`${O}/`, "Stored Home", ["/a"]);
    const previous = new Map([[`${O}/`, { etag: '"v1"', lastModified: null, snapshot: prevSnap }]]);
    const r = await crawlSite(`${O}/`, { ...base, fetchImpl, previous, conditional: true });
    expect(r.pages.find((p) => p.url === `${O}/`)).toBe(prevSnap);
    expect(r.pages.map((p) => p.url).sort()).toEqual([`${O}/`, `${O}/a`]);
    expect(seen.some((s) => s.url === `${O}/a`)).toBe(true);
    expect(r.stats.notModified).toBe(1);
    expect(r.reused.has(`${O}/`)).toBe(true);
    expect(r.reused.has(`${O}/a`)).toBe(false);
  });

  it("304 for a URL with no previous snapshot is treated as a fetch error, not a crash", async () => {
    const { fetchImpl } = makeSite({ [`${O}/`]: notModified });
    const r = await crawlSite(`${O}/`, { ...base, fetchImpl, previous: new Map(), conditional: true });
    expect(r.pages).toEqual([]);
    expect(r.skipped.some((s) => s.url === `${O}/` && s.reason === "error")).toBe(true);
    expect(r.stats.notModified).toBe(0);
  });

  it("conditional false never sends validators and counts bytes", async () => {
    const { fetchImpl, seen } = makeSite({ [`${O}/`]: page("Home", [], { etag: '"e1"', "last-modified": "Thu, 02 Jan 2025 00:00:00 GMT" }) });
    const previous = new Map([[`${O}/`, { etag: '"old"', lastModified: "x", snapshot: snapshotOf(`${O}/`, "Home", []) }]]);
    const r = await crawlSite(`${O}/`, { ...base, fetchImpl, previous });
    for (const s of seen) {
      expect(s.headers["If-None-Match"]).toBeUndefined();
      expect(s.headers["If-Modified-Since"]).toBeUndefined();
    }
    expect(r.stats.fetches).toBe(1);
    expect(r.stats.bytes).toBe(new TextEncoder().encode(html("Home")).length);
    expect(r.validators.get(`${O}/`)).toEqual({ etag: '"e1"', lastModified: "Thu, 02 Jan 2025 00:00:00 GMT" });
    expect(r.reused.size).toBe(0);
  });
});
