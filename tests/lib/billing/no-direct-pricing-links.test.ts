import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../..");

function filesUnder(path: string): string[] {
  const full = join(ROOT, path);
  if (statSync(full).isFile()) return [path];
  return readdirSync(full, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => relative(ROOT, join(e.parentPath, e.name)));
}

/** Signed-in code: every plan link takes its address from `planDestination`. */
const SIGNED_IN = [
  ...["billing", "dashboard", "report", "site", "account", "app"].map((d) => `src/components/${d}`),
  "src/components/audit-progress.tsx",
  "src/app/(app)",
];
/** The default prop a viewer gets when no server parent passed a destination (a signed-out one). */
const ALLOWED = ["src/components/audit-progress.tsx", "src/components/report/report-view.tsx"];

describe("plan links", () => {
  it("no signed-in component links to /pricing directly", () => {
    const literal = /["'`]\/pricing(?![\w-])/g;
    const files = SIGNED_IN.flatMap(filesUnder);
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((f) => (readFileSync(join(ROOT, f), "utf8").match(literal) ?? []).map(() => f));
    // Exactly one each: the default prop, and nothing else in the file.
    expect(hits.sort(), `Use planDestination. Only these may name /pricing, once, as a default prop: ${ALLOWED.join(", ")}`).toEqual(ALLOWED);
  });

  it("no file links to admin.shopify.com/.../pricing_plans", () => {
    const hits = filesUnder("src").filter((f) => /pricing_plans|shopifyPlanPageUrl|planSelectionUrl/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(hits, "Plans are charges HUI creates: there is no plan page on Shopify").toEqual([]);
  });
});
