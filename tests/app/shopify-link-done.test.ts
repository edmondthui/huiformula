import { describe, expect, it, vi } from "vitest";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";

vi.stubEnv("BETTER_AUTH_URL", "https://huiformula.com");
import { GET } from "@/app/api/shopify/link-done/route";

const SITE = "6f1c2d3e-4a5b-4c6d-8e7f-8091a2b3c4d5";
const call = (q: string) => GET(new Request(`https://huiformula.com/api/shopify/link-done${q}`, { headers: { cookie: `${SHOPIFY_PASS_COOKIE}=sealed` } }));
const passCleared = (res: Response) => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${SHOPIFY_PASS_COOKIE}=`))!;
  expect(raw).toMatch(new RegExp(`^${SHOPIFY_PASS_COOKIE}=;`));
  expect(raw).toMatch(/Max-Age=0/);
  expect(raw).toMatch(/Path=\/;/);
};

describe("GET /api/shopify/link-done", () => {
  it("clears the store pass and goes to the site's Settings", async () => {
    const res = await call(`?site=${SITE}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`https://huiformula.com/sites/${SITE}/settings`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    passCleared(res);
  });

  it("anything but a site id goes to the dashboard (never somewhere else)", async () => {
    for (const q of ["", "?site=", "?site=https://evil.example", "?site=..%2F..%2Fevil", "?site=//evil.example"]) {
      const res = await call(q);
      expect(res.headers.get("location")).toBe("https://huiformula.com/dashboard");
      passCleared(res);
    }
  });
});
