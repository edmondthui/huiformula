import { describe, expect, it } from "vitest";
import {
  canonicalizeLink,
  InvalidUrlError,
  isSameSite,
  normalizeInputUrl,
} from "@/lib/crawl/url";

describe("normalizeInputUrl", () => {
  it.each([
    "example.com",
    "http://www.example.com/blog?x=1",
    "HTTPS://Example.COM/",
    "  example.com  ",
    "https://shop.example.com",
    "example.com:8080/x",
  ])("%s -> domain example.com", (input) => {
    expect(normalizeInputUrl(input).domain).toBe("example.com");
  });

  it("uses the registrable domain for multi-part TLDs", () => {
    expect(normalizeInputUrl("blog.example.co.uk").domain).toBe("example.co.uk");
  });

  it("treats private suffixes (github.io) as separate sites", () => {
    expect(normalizeInputUrl("a.github.io").domain).toBe("a.github.io");
    expect(normalizeInputUrl("b.github.io").domain).toBe("b.github.io");
    expect(normalizeInputUrl("www.a.github.io").domain).toBe("a.github.io");
    expect(normalizeInputUrl("x.vercel.app").domain).toBe("x.vercel.app");
  });

  it("adds https, lowercases host, keeps path and query, drops hash", () => {
    expect(normalizeInputUrl("Example.COM/Blog?x=1#top")).toEqual({
      startUrl: "https://example.com/Blog?x=1",
      origin: "https://example.com",
      domain: "example.com",
    });
  });

  it("keeps non-default port in origin", () => {
    expect(normalizeInputUrl("http://example.com:8080/a").origin).toBe(
      "http://example.com:8080",
    );
  });

  it.each([
    "localhost",
    "http://localhost:3000",
    "foo.localhost",
    "http://192.168.1.1",
    "http://127.0.0.1",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://172.31.255.255",
    "http://169.254.169.254",
    "http://0.0.0.0",
    "http://8.8.8.8",
    "http://[::1]",
    "http://[fd00::1]",
    "http://[2001:db8::1]",
    "intranet",
    "foo.internal",
    "metadata.google.internal",
    "a.local",
    "x.home.arpa",
    "1.0.0.127.in-addr.arpa",
    "a.localdomain",
    "a.test",
    "a.example",
    "a.invalid",
    "abc.onion",
    "printer.lan",
    "a.corp",
    "a.intranet",
    "a.private",
    "ftp://x.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
    "   ",
    "http://",
  ])("rejects %j", (input) => {
    expect(() => normalizeInputUrl(input)).toThrow(InvalidUrlError);
  });
});

describe("canonicalizeLink", () => {
  const base = "https://example.com/a/b";
  it("resolves relative links and strips hash", () => {
    expect(canonicalizeLink("../c#x", base)).toBe("https://example.com/c");
    expect(canonicalizeLink("/d?q=1", base)).toBe("https://example.com/d?q=1");
  });
  it.each(["mailto:a@b.com", "tel:123", "javascript:void(0)", "ftp://x.com/f", "data:text/html,x"])(
    "returns null for %s",
    (href) => {
      expect(canonicalizeLink(href, base)).toBeNull();
    },
  );
  it("returns null for unparseable input", () => {
    expect(canonicalizeLink("http://", base)).toBeNull();
  });
});

describe("isSameSite", () => {
  it("treats www and apex as same", () => {
    expect(isSameSite("https://www.example.com/x", "https://example.com")).toBe(true);
    expect(isSameSite("https://example.com/x", "https://www.example.com")).toBe(true);
  });
  it("treats other subdomains and domains as different", () => {
    expect(isSameSite("https://blog.example.com/", "https://example.com")).toBe(false);
    expect(isSameSite("https://other.com/", "https://example.com")).toBe(false);
    expect(isSameSite("https://notexample.com/", "https://example.com")).toBe(false);
  });
  it("returns false for invalid urls", () => {
    expect(isSameSite("not a url", "https://example.com")).toBe(false);
  });
});
