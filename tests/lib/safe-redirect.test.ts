import { describe, expect, it } from "vitest";
import { safeRedirectPath } from "@/lib/safe-redirect";

describe("safeRedirectPath", () => {
  it("allows same-origin paths", () => {
    expect(safeRedirectPath("/audits/x", "/")).toBe("/audits/x");
    expect(safeRedirectPath("/start?url=a.com#h", "/")).toBe("/start?url=a.com#h");
  });

  it.each(["//x", "/\\x", "/%5Cx", "/%2F%2Fx", "https://evil.com", "javascript:alert(1)", "\t/x", "/\t/x", "", null])(
    "rejects %j",
    (bad) => {
      expect(safeRedirectPath(bad, "/fallback")).toBe("/fallback");
    },
  );
});
