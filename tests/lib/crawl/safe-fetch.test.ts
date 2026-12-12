import { describe, expect, it, vi } from "vitest";
import { createSafeFetch, isPrivateAddress } from "@/lib/crawl/safe-fetch";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "100.127.255.255", "0.0.0.0", "0.1.2.3", "224.0.0.1",
    "240.0.0.1", "255.255.255.255", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "ff02::1",
    "64:ff9b::7f00:1", "2002:c0a8:0101::1", "not-an-ip", "",
  ])("blocks %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each([
    "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
    "169.253.1.1", "223.255.255.255", "93.184.216.34", "2606:4700:4700::1111",
    "::ffff:8.8.8.8", "2001:4860:4860::8888",
  ])("allows %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("createSafeFetch", () => {
  const ok = () => new Response("ok");
  const make = (addrs: string[]) => {
    const fetchImpl = vi.fn(async () => ok());
    const resolve = vi.fn(async () => addrs);
    return { fetchImpl, resolve, safe: createSafeFetch({ resolve, fetchImpl }) };
  };

  it("fetches public hosts, forcing redirect: manual", async () => {
    const { safe, fetchImpl } = make(["93.184.216.34"]);
    await safe("https://example.com/a");
    expect(fetchImpl).toHaveBeenCalledWith("https://example.com/a", expect.objectContaining({ redirect: "manual" }));
  });

  it("rejects when ANY resolved address is private", async () => {
    const { safe, fetchImpl } = make(["93.184.216.34", "10.0.0.5"]);
    await expect(safe("https://evil.example/")).rejects.toThrow("blocked: private address");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects IP literals without resolving, incl. metadata endpoint and mapped v6", async () => {
    const { safe, resolve, fetchImpl } = make(["93.184.216.34"]);
    await expect(safe("http://169.254.169.254/latest/meta-data")).rejects.toThrow("blocked");
    await expect(safe("http://[::ffff:127.0.0.1]/")).rejects.toThrow("blocked");
    await expect(safe("http://2130706433/")).rejects.toThrow("blocked"); // decimal form normalized by URL
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects non-http schemes and non-standard ports", async () => {
    const { safe, fetchImpl } = make(["93.184.216.34"]);
    await expect(safe("ftp://example.com/")).rejects.toThrow("blocked");
    await expect(safe("file:///etc/passwd")).rejects.toThrow("blocked");
    await expect(safe("https://example.com:8443/")).rejects.toThrow("blocked: port");
    await expect(safe("http://example.com:22/")).rejects.toThrow("blocked: port");
    await safe("http://example.com:80/");
    await safe("https://example.com:443/");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("treats DNS failure as an error and does not fetch", async () => {
    const fetchImpl = vi.fn(async () => ok());
    const safe = createSafeFetch({ resolve: async () => { throw new Error("ENOTFOUND"); }, fetchImpl });
    await expect(safe("https://nope.example/")).rejects.toThrow("dns lookup failed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("re-resolves on every call (each redirect hop is checked)", async () => {
    const resolve = vi.fn<(h: string) => Promise<string[]>>()
      .mockResolvedValueOnce(["93.184.216.34"])
      .mockResolvedValueOnce(["127.0.0.1"]);
    const safe = createSafeFetch({ resolve, fetchImpl: async () => ok() });
    await safe("https://a.example/");
    await expect(safe("https://b.example/")).rejects.toThrow("blocked");
  });
});
