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
    const time = (n: number) => {
      const start = performance.now();
      const r = parseSitemapXml("<loc>".repeat(n));
      expect(r.locs).toEqual([]);
      return performance.now() - start;
    };
    time(1_000); // warm up
    const small = time(50_000);
    const large = time(200_000);
    // Quadratic parsing of 200k tags would take minutes; linear takes milliseconds. Generous
    // bounds so a loaded CI machine cannot flake: 4x input may cost at most ~12x the time.
    expect(large).toBeLessThan(2_000);
    expect(large).toBeLessThan(small * 12 + 100);
  });
});
