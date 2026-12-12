import { describe, expect, it } from "vitest";
import { parseSitemapXml } from "@/lib/crawl/sitemap";

describe("parseSitemapXml", () => {
  it("parses a normal sitemap with entities, CDATA and attributes", () => {
    const r = parseSitemapXml(
      `<urlset><url><loc>https://a.test/x?a=1&amp;b=2</loc></url><url><LOC lang="x"><![CDATA[https://a.test/y]]></LOC></url><location>no</location></urlset>`,
    );
    expect(r).toEqual({ isIndex: false, locs: ["https://a.test/x?a=1&b=2", "https://a.test/y"] });
  });

  it("is linear on hostile unclosed <loc> input", () => {
    const start = performance.now();
    const r = parseSitemapXml("<loc>".repeat(200_000));
    expect(performance.now() - start).toBeLessThan(200);
    expect(r.locs).toEqual([]);
  });
});
