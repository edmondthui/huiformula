import { describe, expect, it, vi } from "vitest";
import { crawlSite, type FetchLike } from "@/lib/crawl/crawler";

type Spec = { status?: number; type?: string; body?: string | ReadableStream<Uint8Array>; headers?: Record<string, string> };

function makeSite(routes: Record<string, Spec | string>) {
  const requests: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    requests.push(url);
    const raw = routes[url];
    if (raw === undefined) return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
    const spec: Spec = typeof raw === "string" ? { body: raw } : raw;
    return new Response(spec.body ?? "", {
      status: spec.status ?? 200,
      headers: { "content-type": spec.type ?? "text/html; charset=utf-8", ...spec.headers },
    });
  };
  return { fetchImpl, requests };
}

const html = (title: string, links: string[] = []) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1>${links.map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;
const redirect = (to: string, status = 301): Spec => ({ status, headers: { location: to }, type: "text/plain" });
const base = { delayMs: 0, concurrency: 3 };
const urlsOf = (r: Awaited<ReturnType<typeof crawlSite>>) => r.pages.map((p) => p.url).sort();

describe("crawlSite", () => {
  it("crawls breadth-first from the start page and discovers internal links", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": html("Home", ["/a", "/b"]),
      "https://example.com/a": html("A", ["/c"]),
      "https://example.com/b": html("B"),
      "https://example.com/c": html("C"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl });
    expect(urlsOf(r)).toEqual(["https://example.com/", "https://example.com/a", "https://example.com/b", "https://example.com/c"]);
    expect(r.pages[0]!.title).toBe("Home");
    expect(r.origin).toBe("https://example.com");
    expect(r.robotsTxt.found).toBe(false);
    expect(r.blocked).toBe(false);
  });

  it("respects robots disallow", async () => {
    const { fetchImpl, requests } = makeSite({
      "https://example.com/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /private\n" },
      "https://example.com/": html("Home", ["/private/x", "/ok"]),
      "https://example.com/ok": html("OK"),
      "https://example.com/private/x": html("Secret"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl });
    expect(urlsOf(r)).toEqual(["https://example.com/", "https://example.com/ok"]);
    expect(r.skipped).toContainEqual({ url: "https://example.com/private/x", reason: "robots" });
    expect(requests).not.toContain("https://example.com/private/x");
    expect(r.robotsTxt.found).toBe(true);
    expect(r.robotsTxt.blocksAll).toBe(false);
  });

  it("treats a failing robots.txt as allow-all", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/robots.txt": { status: 500, type: "text/plain", body: "oops" },
      "https://example.com/": html("Home"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.robotsTxt).toMatchObject({ found: false, raw: null, blocksAll: false });
    expect(r.pages).toHaveLength(1);
  });

  it("detects GPTBot disallow", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/robots.txt": { type: "text/plain", body: "User-agent: GPTBot\nDisallow: /\n\nUser-agent: CCBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n" },
      "https://example.com/": html("Home"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.robotsTxt.blockedAiCrawlers.sort()).toEqual(["CCBot", "GPTBot"]);
    expect(r.robotsTxt.blocksAll).toBe(false);
    expect(r.pages).toHaveLength(1);
  });

  it("flags blocksAll and skips everything when * is disallowed", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /\n" },
      "https://example.com/": html("Home"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.robotsTxt.blocksAll).toBe(true);
    expect(r.pages).toHaveLength(0);
    expect(r.skipped).toContainEqual({ url: "https://example.com/", reason: "robots" });
    expect(r.robotsTxt.blockedAiCrawlers).toHaveLength(5);
  });

  it("stops at maxPages and records cap skips", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": html("Home", ["/1", "/2", "/3", "/4", "/5"]),
      ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`https://example.com/${n}`, html(`P${n}`)])),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 3, fetchImpl });
    expect(r.pages).toHaveLength(3);
    const capped = r.skipped.filter((s) => s.reason === "cap");
    expect(capped).toHaveLength(3);
    expect(new Set([...r.pages.map((p) => p.url), ...capped.map((s) => s.url)]).size).toBe(6);
  });

  it("follows up to 3 redirects and records chain; 4th is error", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": html("Home", ["/r1", "/loop1"]),
      "https://example.com/r1": redirect("/r2"),
      "https://example.com/r2": redirect("/r3"),
      "https://example.com/r3": redirect("/final"),
      "https://example.com/final": html("Final"),
      "https://example.com/loop1": redirect("/loop2"),
      "https://example.com/loop2": redirect("/loop3"),
      "https://example.com/loop3": redirect("/loop4"),
      "https://example.com/loop4": redirect("/loop5"),
      "https://example.com/loop5": html("never"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 20, fetchImpl });
    const fin = r.pages.find((p) => p.url === "https://example.com/final");
    expect(fin?.redirectChain).toEqual(["https://example.com/r1", "https://example.com/r2", "https://example.com/r3"]);
    expect(r.pages.find((p) => p.url.includes("loop"))).toBeUndefined();
    expect(r.skipped.find((s) => s.url === "https://example.com/loop1")).toMatchObject({ reason: "error", detail: expect.stringContaining("redirect") });
  });

  it("follows http->https and apex<->www redirects on the same site", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": redirect("https://www.example.com/"),
      "https://www.example.com/": html("Home", ["/a"]),
      "https://www.example.com/a": html("A"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(urlsOf(r)).toEqual(["https://www.example.com/", "https://www.example.com/a"]);
    expect(r.pages.find((p) => p.url === "https://www.example.com/")?.redirectChain).toEqual(["https://example.com/"]);
  });

  it("does not follow an off-site redirect and never requests the target", async () => {
    const { fetchImpl, requests } = makeSite({
      "https://example.com/": html("Home", ["/out"]),
      "https://example.com/out": redirect("https://evil.test/steal"),
      "https://evil.test/steal": html("evil"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.skipped).toContainEqual(expect.objectContaining({ url: "https://example.com/out", reason: "off_site" }));
    expect(requests.some((u) => u.includes("evil.test"))).toBe(false);
  });

  it("skips PDF as non_html", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": html("Home", ["/doc.pdf"]),
      "https://example.com/doc.pdf": { type: "application/pdf", body: "%PDF-1.4 ..." },
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.pages).toHaveLength(1);
    expect(r.skipped).toContainEqual(expect.objectContaining({ url: "https://example.com/doc.pdf", reason: "non_html" }));
  });

  it("truncates 20MB body without throwing", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode("<p>word </p>".repeat(8192)); // ~96KB
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ >= 200) return controller.close(); // ~20MB available
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    const { fetchImpl } = makeSite({ "https://example.com/": { body } });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, maxBytes: 1_000_000, fetchImpl });
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]!.truncated).toBe(true);
    expect(r.skipped).toContainEqual(expect.objectContaining({ url: "https://example.com/", reason: "too_large" }));
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(40);
  });

  it("ignores off-site links", async () => {
    const { fetchImpl, requests } = makeSite({
      "https://example.com/": html("Home", ["https://other.com/x", "https://blog.example.com/y", "/in"]),
      "https://example.com/in": html("In"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl });
    expect(urlsOf(r)).toEqual(["https://example.com/", "https://example.com/in"]);
    expect(requests.some((u) => u.includes("other.com") || u.includes("blog.example.com"))).toBe(false);
  });

  it("seeds from sitemap index (one level deep) and robots Sitemap line", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/robots.txt": { type: "text/plain", body: "User-agent: *\nAllow: /\nSitemap: https://example.com/sm-index.xml\n" },
      "https://example.com/sm-index.xml": { type: "application/xml", body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://example.com/sm1.xml</loc></sitemap><sitemap><loc>https://example.com/sm2.xml</loc></sitemap></sitemapindex>` },
      "https://example.com/sm1.xml": { type: "application/xml", body: `<urlset><url><loc>https://example.com/s1?a=1&amp;b=2</loc></url></urlset>` },
      "https://example.com/sm2.xml": { type: "application/xml", body: `<urlset><url><loc><![CDATA[https://example.com/s2]]></loc></url><url><loc>https://elsewhere.com/s3</loc></url></urlset>` },
      "https://example.com/": html("Home"),
      "https://example.com/s1?a=1&b=2": html("S1"),
      "https://example.com/s2": html("S2"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl });
    expect(r.sitemap.found).toBe(true);
    expect(r.sitemap.urls).toEqual(expect.arrayContaining(["https://example.com/s1?a=1&b=2", "https://example.com/s2"]));
    expect(urlsOf(r)).toEqual(["https://example.com/", "https://example.com/s1?a=1&b=2", "https://example.com/s2"]);
  });

  it("caps robots Sitemap lines at 5 roots and dedupes", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `Sitemap: https://example.com/sm${i % 500}.xml`).join("\n");
    const { fetchImpl, requests } = makeSite({
      "https://example.com/robots.txt": { type: "text/plain", body: `User-agent: *\nAllow: /\n${lines}\n` },
      "https://example.com/": html("Home"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl });
    expect(requests.filter((u) => /\/sm\d+\.xml$/.test(u))).toHaveLength(5);
    expect(r.sitemap.errors.some((e) => e.includes("sitemap limit reached: 495 not fetched"))).toBe(true);
  });

  it("caps total sitemap fetches at 20 for a large index", async () => {
    const kids = Array.from({ length: 100 }, (_, i) => `<sitemap><loc>https://example.com/c${i}.xml</loc></sitemap>`).join("");
    const { fetchImpl, requests } = makeSite({
      "https://example.com/sitemap.xml": { type: "application/xml", body: `<sitemapindex>${kids}</sitemapindex>` },
      "https://example.com/": html("Home"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl });
    expect(requests.filter((u) => u.endsWith(".xml"))).toHaveLength(20);
    expect(r.sitemap.errors.some((e) => e.includes("sitemap limit reached: 81 not fetched"))).toBe(true);
  });

  it("falls back to /sitemap.xml and records sitemap errors", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/sitemap.xml": { type: "application/xml", body: `<urlset><url><loc>https://example.com/p</loc></url></urlset>` },
      "https://example.com/": html("Home"),
      "https://example.com/p": html("P"),
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl });
    expect(r.sitemap).toMatchObject({ found: true, urls: ["https://example.com/p"], errors: [] });
    const none = await crawlSite("https://example.com/", { ...base, maxPages: 10, fetchImpl: makeSite({ "https://example.com/": html("Home") }).fetchImpl });
    expect(none.sitemap.found).toBe(false);
    expect(none.sitemap.errors.length).toBeGreaterThan(0);
  });

  it("detects llms.txt only when not an HTML soft-404", async () => {
    const yes = await crawlSite("https://example.com/", { ...base, maxPages: 2, fetchImpl: makeSite({ "https://example.com/": html("H"), "https://example.com/llms.txt": { type: "text/plain", body: "# site" } }).fetchImpl });
    const soft = await crawlSite("https://example.com/", { ...base, maxPages: 2, fetchImpl: makeSite({ "https://example.com/": html("H"), "https://example.com/llms.txt": html("Not found page") }).fetchImpl });
    expect(yes.llmsTxt.found).toBe(true);
    expect(soft.llmsTxt.found).toBe(false);
  });

  it("marks blocked when every page is 403 with cf challenge", async () => {
    const { fetchImpl } = makeSite({
      "https://example.com/": { status: 403, body: `<html><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></body></html>` },
    });
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.blocked).toBe(true);
  });

  it("marks blocked on bare 429 / 503, but not on 404 or when any page is 2xx", async () => {
    const bare = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl: makeSite({ "https://example.com/": { status: 429, body: "slow down" } }).fetchImpl });
    expect(bare.blocked).toBe(true);
    const nf = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl: makeSite({ "https://example.com/": { status: 404, body: "gone" } }).fetchImpl });
    expect(nf.blocked).toBe(false);
    const mixed = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl: makeSite({ "https://example.com/": html("Home", ["/x"]), "https://example.com/x": { status: 403, body: "no" } }).fetchImpl });
    expect(mixed.blocked).toBe(false);
  });

  it("records fetch errors (including blocked addresses) as skipped 'error'", async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/")) throw new Error("blocked: private address");
      return new Response("", { status: 404 });
    };
    const r = await crawlSite("https://example.com/", { ...base, maxPages: 5, fetchImpl });
    expect(r.pages).toHaveLength(0);
    expect(r.skipped).toContainEqual({ url: "https://example.com/", reason: "error", detail: "blocked: private address" });
    expect(r.blocked).toBe(false);
  });

  it("httpsRedirect: true when http redirects to https, false when served over http, null on error", async () => {
    const mk = (httpSpec: Spec | "throw") => {
      const inner = makeSite({ "https://example.com/": html("Home"), ...(httpSpec === "throw" ? {} : { "http://example.com/": httpSpec }) }).fetchImpl;
      const fetchImpl: FetchLike = async (url, init) => {
        if (httpSpec === "throw" && url === "http://example.com/") throw new Error("ECONNREFUSED");
        return inner(url, init);
      };
      return fetchImpl;
    };
    const t = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl: mk(redirect("https://example.com/")) });
    const wwwT = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl: mk(redirect("https://www.example.com/")) });
    const f = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl: mk({ body: html("insecure") }) });
    const offsite = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl: mk(redirect("https://evil.test/")) });
    const n = await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl: mk("throw") });
    expect([t.httpsRedirect, wwwT.httpsRedirect, f.httpsRedirect, offsite.httpsRedirect, n.httpsRedirect]).toEqual([true, true, false, null, null]);
  });

  it("passes manual redirect, a timeout signal and the user agent on every request", async () => {
    const seen: { redirect?: string; signal?: AbortSignal; ua?: string }[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      seen.push({ redirect: init?.redirect, signal: init?.signal, ua: init?.headers?.["User-Agent"] });
      return new Response("<html></html>", { headers: { "content-type": "text/html" } });
    };
    await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl });
    expect(seen.length).toBeGreaterThan(3);
    for (const s of seen) {
      expect(s.redirect).toBe("manual");
      expect(s.signal).toBeInstanceOf(AbortSignal);
      expect(s.ua).toBe("HUIbot/1.0 (+https://huiformula.com/bot)");
    }
  });

  it("honors the per-host delay", async () => {
    const times: number[] = [];
    const fetchImpl: FetchLike = async (url) => {
      times.push(Date.now());
      return new Response(url.endsWith("/") ? html("Home", ["/a"]) : "<html></html>", { headers: { "content-type": "text/html" } });
    };
    await crawlSite("https://example.com/", { maxPages: 2, concurrency: 5, delayMs: 20, fetchImpl });
    const sorted = [...times].sort((a, b) => a - b);
    // Each request waits for the previous one's actual start + 20ms (1ms tolerance for clock rounding).
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]! - sorted[i - 1]!).toBeGreaterThanOrEqual(19);
    expect(sorted.length).toBeGreaterThanOrEqual(5);
  });

  it("the cookie is sent to the store's host and not to another host", async () => {
    const S = "https://teddy-shop.com";
    const sent: { url: string; cookie: string | undefined }[] = [];
    const routes: Record<string, Spec | string> = {
      [`${S}/`]: html("Home", ["/a", "https://www.teddy-shop.com/w", "https://cdn.teddy-shop.com/c", "/leave", "/loop", "https://teddy-shop.com.evil.test/x"]),
      [`${S}/a`]: html("A"),
      "https://www.teddy-shop.com/w": html("W"),
      // A redirect that leaves the host and comes back: the cookie stays behind from the hop that left.
      [`${S}/loop`]: redirect("https://www.teddy-shop.com/back"),
      "https://www.teddy-shop.com/back": redirect(`${S}/after`),
      [`${S}/after`]: html("After"),
      [`${S}/leave`]: redirect("https://other.example/landing"),
    };
    const fetchImpl: FetchLike = async (url, init) => {
      sent.push({ url, cookie: init?.headers?.Cookie });
      const raw = routes[url];
      if (raw === undefined) return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
      const spec: Spec = typeof raw === "string" ? { body: raw } : raw;
      return new Response(spec.body ?? "", { status: spec.status ?? 200, headers: { "content-type": spec.type ?? "text/html", ...spec.headers } });
    };
    await crawlSite(`${S}/`, { ...base, maxPages: 20, fetchImpl, sameOriginHeaders: { Cookie: "storefront_digest=abc" } });
    const withCookie = sent.filter((s) => s.cookie !== undefined).map((s) => s.url);
    expect(withCookie.length).toBeGreaterThan(0);
    for (const url of withCookie) expect(new URL(url).origin).toBe(S);
    expect(withCookie).toEqual(expect.arrayContaining([`${S}/`, `${S}/a`, `${S}/robots.txt`, `${S}/loop`, `${S}/leave`]));
    // Same site but another host, the plain-http probe, another host, and the hop back after leaving.
    const without = sent.filter((s) => s.cookie === undefined).map((s) => s.url);
    expect(without).toEqual(expect.arrayContaining(["https://www.teddy-shop.com/w", "https://www.teddy-shop.com/back", "http://teddy-shop.com/", `${S}/after`]));
    expect(sent.some((s) => s.url.startsWith("https://other.example") || s.url.includes("evil") || s.url.includes("cdn."))).toBe(false);
  });

  it("the cookie's origin is exact: another port and a trailing-dot host go without it; an uppercase host is the same origin", async () => {
    const S = "https://teddy-shop.com";
    const sent: { url: string; cookie: string | undefined }[] = [];
    const routes: Record<string, string> = {
      [`${S}/`]: html("Home", ["https://teddy-shop.com:8443/p", "https://teddy-shop.com./d", "https://TEDDY-SHOP.com/u"]),
      "https://teddy-shop.com:8443/p": html("P"),
      "https://teddy-shop.com./d": html("D"),
      [`${S}/u`]: html("U"),
    };
    const fetchImpl: FetchLike = async (url, init) => {
      sent.push({ url, cookie: init?.headers?.Cookie });
      const body = routes[url];
      return body === undefined
        ? new Response("not found", { status: 404, headers: { "content-type": "text/plain" } })
        : new Response(body, { headers: { "content-type": "text/html" } });
    };
    await crawlSite(`${S}/`, { ...base, maxPages: 20, fetchImpl, sameOriginHeaders: { Cookie: "storefront_digest=abc" } });
    for (const s of sent) {
      const u = new URL(s.url);
      if (u.port !== "" || u.hostname.endsWith(".")) expect(s.cookie).toBeUndefined();
    }
    expect(sent.find((s) => s.url === `${S}/u`)?.cookie).toBe("storefront_digest=abc");
    expect(sent.filter((s) => s.cookie !== undefined).every((s) => new URL(s.url).origin === S)).toBe(true);
  });

  it("without sameOriginHeaders no Cookie header is sent", async () => {
    const seen: (string | undefined)[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      seen.push(init?.headers?.Cookie);
      return new Response(html("Home"), { headers: { "content-type": "text/html" } });
    };
    await crawlSite("https://example.com/", { ...base, maxPages: 1, fetchImpl });
    expect(seen.every((c) => c === undefined)).toBe(true);
  });

  it("rejects an invalid start URL", async () => {
    await expect(crawlSite("http://127.0.0.1/", { ...base, maxPages: 1, fetchImpl: vi.fn() })).rejects.toThrow();
  });
});
