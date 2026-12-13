import { describe, expect, it } from "vitest";
import { parseMoveSiteArgs } from "@/lib/dashboard/move-site-args";

const SITE = "123e4567-e89b-12d3-a456-426614174000";
const err = (argv: string[]) => {
  const r = parseMoveSiteArgs(argv);
  return r.ok ? null : r.error;
};

describe("parseMoveSiteArgs", () => {
  it("requires both --site-id and --to-account", () => {
    expect(err([])).toMatch(/Usage/);
    expect(err(["--site-id", SITE])).toMatch(/Usage/);
    expect(err(["--to-account", "a@b.com"])).toMatch(/Usage/);
  });
  it("rejects a bad uuid, a bad email, positionals and unknown flags", () => {
    expect(err(["--site-id", "nope", "--to-account", "a@b.com"])).toMatch(/UUID/);
    expect(err(["--site-id", SITE, "--to-account", "nope"])).toMatch(/email/);
    expect(err(["extra", "--site-id", SITE, "--to-account", "a@b.com"])).toMatch(/Usage/);
    expect(err(["--site-id", SITE, "--to-account", "a@b.com", "--nope"])).toMatch(/Usage/);
  });
  it("normalizes a valid command line", () => {
    expect(parseMoveSiteArgs(["--site-id", ` ${SITE.toUpperCase()} `, "--to-account", " Me@Example.com "])).toEqual({ ok: true, args: { siteId: SITE, toAccount: "me@example.com", dryRun: false } });
    const r = parseMoveSiteArgs(["--site-id", SITE, "--to-account", "a@b.com", "--dry-run"]);
    expect(r.ok && r.args.dryRun).toBe(true);
  });
});
