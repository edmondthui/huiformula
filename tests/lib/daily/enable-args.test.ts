import { describe, expect, it } from "vitest";
import { checkMatchCount, parseEnableDailyArgs } from "@/lib/daily/enable-args";

const SITE = "123e4567-e89b-12d3-a456-426614174000";
const err = (argv: string[]) => {
  const r = parseEnableDailyArgs(argv);
  return r.ok ? null : r.error;
};

describe("parseEnableDailyArgs", () => {
  it("requires --account or --site-id", () => {
    expect(err(["example.com"])).toMatch(/--account.*--site-id/);
    expect(err(["example.com", "--hour", "5"])).toMatch(/--account/);
  });
  it("rejects both selectors, a bad uuid, a bad email, a missing or extra domain", () => {
    expect(err(["e.com", "--account", "a@b.com", "--site-id", SITE])).toMatch(/not both/);
    expect(err(["e.com", "--site-id", "nope"])).toMatch(/UUID/);
    expect(err(["e.com", "--account", "nope"])).toMatch(/email/);
    expect(err(["--account", "a@b.com"])).toMatch(/Usage/);
    expect(err(["a.com", "b.com", "--account", "a@b.com"])).toMatch(/Usage/);
  });
  it("rejects unknown flags", () => {
    expect(err(["e.com", "--account", "a@b.com", "--nope"])).toMatch(/Usage/);
  });
  it("validates --hour 0-23 and --tz", () => {
    for (const h of ["24", "-1", "5.5", "x", ""]) expect(err(["e.com", "--account", "a@b.com", "--hour", h])).toMatch(/--hour/);
    expect(err(["e.com", "--account", "a@b.com", "--tz", "Mars/Base"])).toMatch(/--tz/);
  });
  it("normalizes a valid command line", () => {
    const r = parseEnableDailyArgs([" Example.COM ", "--account", " Me@Example.com ", "--hour", "0", "--tz", "America/New_York", "--all"]);
    expect(r).toEqual({ ok: true, args: { domain: "example.com", account: "me@example.com", siteId: null, all: true, hour: 0, tz: "America/New_York" } });
    expect(parseEnableDailyArgs(["e.com", "--site-id", SITE.toUpperCase()])).toMatchObject({ ok: true, args: { siteId: SITE, account: null, all: false, hour: null, tz: null } });
  });
});

describe("checkMatchCount", () => {
  it("refuses zero matches, and several without --all", () => {
    expect(checkMatchCount(0, true).ok).toBe(false);
    expect(checkMatchCount(2, false)).toMatchObject({ ok: false, error: expect.stringContaining("--all") });
  });
  it("allows one match, or several with --all", () => {
    expect(checkMatchCount(1, false).ok).toBe(true);
    expect(checkMatchCount(3, true).ok).toBe(true);
  });
});
