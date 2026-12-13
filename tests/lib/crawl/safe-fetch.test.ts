import { describe, expect, it, vi } from "vitest";
import type { LookupAddress } from "node:dns";
import { createSafeFetch, createSafeLookup, isPrivateAddress, safeDispatcher } from "@/lib/crawl/safe-fetch";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "100.127.255.255", "0.0.0.0", "0.1.2.3", "224.0.0.1",
    "240.0.0.1", "255.255.255.255", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "ff02::1",
    "64:ff9b::7f00:1", "2002:c0a8:0101::1", "not-an-ip", "",
    "2001:db8::1", "2001:db8:ffff::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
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

describe("connect-time DNS check (rebinding)", () => {
  type Dns = (host: string, opts: { all: true }, cb: (err: NodeJS.ErrnoException | null, addrs: LookupAddress[]) => void) => void;
  const dnsReturning = (addrs: string[]): Dns => (_h, _o, cb) =>
    cb(null, addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  const call = (dns: Dns, all = false) =>
    new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) =>
      createSafeLookup(dns)("example.com", { all }, (err, address, family) => resolve({ err, address, family })),
    );

  it("rejects when any address the host resolves to at connect time is private", async () => {
    for (const addrs of [["127.0.0.1"], ["93.184.216.34", "10.0.0.5"], ["::1"], []]) {
      const r = await call(dnsReturning(addrs));
      expect(r.err?.message).toMatch(/blocked/);
    }
  });

  it("passes public addresses through (single and all)", async () => {
    expect(await call(dnsReturning(["93.184.216.34"]))).toEqual({ err: null, address: "93.184.216.34", family: 4 });
    const all = await call(dnsReturning(["93.184.216.34", "2606:4700:4700::1111"]), true);
    expect(all.err).toBeNull();
    expect(all.address).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
  });

  it("propagates DNS errors", async () => {
    const r = await call((_h, _o, cb) => cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []));
    expect(r.err?.message).toBe("ENOTFOUND");
  });

  it("every fetch goes through the pinned dispatcher", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok"));
    const safe = createSafeFetch({ resolve: async () => ["93.184.216.34"], fetchImpl });
    await safe("https://example.com/a");
    await safe("http://example.com/b");
    for (const [, init] of fetchImpl.mock.calls as unknown as [string, { dispatcher?: unknown }][]) {
      expect(init.dispatcher).toBe(safeDispatcher);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("the real dispatcher refuses to connect to a host name that resolves to loopback", async () => {
    const { createServer } = await import("node:http");
    const { fetch } = await import("undici");
    const server = createServer((_req, res) => res.end("secret")).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as { port: number };
    try {
      const err = await fetch(`http://localhost:${port}/`, { dispatcher: safeDispatcher }).then(() => null, (e: unknown) => e);
      expect(err).not.toBeNull();
      expect(String((err as { cause?: unknown }).cause ?? err)).toMatch(/blocked/);
    } finally {
      server.close();
    }
  });
});
