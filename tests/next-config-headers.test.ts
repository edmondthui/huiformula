import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

async function headersFor(path: string): Promise<Map<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const rule = rules.find((r) => r.source === "/:path*");
  expect(rule, `a catch-all rule covering ${path}`).toBeDefined();
  return new Map(rule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
}

describe("security headers (next.config.ts)", () => {
  it("sets the standard hardening headers on every route", async () => {
    const h = await headersFor("/");
    expect(h.get("x-frame-options")).toBe("DENY");
    expect(h.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains");
    expect(h.get("x-content-type-options")).toBe("nosniff");
    expect(h.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const pp = h.get("permissions-policy")!;
    for (const f of ["camera=()", "microphone=()", "geolocation=()", "payment=()", "usb=()"]) expect(pp).toContain(f);
  });

  it("sets a CSP that blocks framing, plugins, base hijacking and foreign form targets", async () => {
    const csp = (await headersFor("/")).get("content-security-policy")!;
    const directives = new Map(
      csp.split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
        const [name, ...values] = d.split(/\s+/);
        return [name!, values] as const;
      }),
    );
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("form-action")).toEqual(
      expect.arrayContaining(["'self'", "https://checkout.stripe.com", "https://billing.stripe.com", "https://accounts.google.com"]),
    );
    expect(directives.get("connect-src")).toEqual(expect.arrayContaining(["'self'", "https://api.trigger.dev"]));
    expect(directives.get("script-src")).toEqual(expect.arrayContaining(["'self'"]));
    // Cloudflare Turnstile: its script, its challenge iframe and its own calls home. Nothing else may frame.
    expect(directives.get("script-src")).toContain("https://challenges.cloudflare.com");
    expect(directives.get("connect-src")).toContain("https://challenges.cloudflare.com");
    expect(directives.get("frame-src")).toEqual(["https://challenges.cloudflare.com"]);
    expect(csp).not.toMatch(/\n/);
  });
});
