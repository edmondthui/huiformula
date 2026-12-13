import { describe, expect, it } from "vitest";
import { auditReports, findings, runs, sites } from "@/lib/db/schema";
import { buildReportView, getOwnedRun } from "@/lib/report/view";
import { createTestDb } from "../../helpers/db";

async function seed(accountId = "acct_1") {
  const db = await createTestDb();
  const [site] = await db.insert(sites).values({ accountId, url: "https://example.com", domain: "example.com" }).returning();
  const [run] = await db
    .insert(runs)
    .values({ siteId: site.id, type: "audit", mode: "free", status: "succeeded", tokenBudget: 1000 })
    .returning();
  return { db, run };
}

describe("buildReportView", () => {
  it("returns null before a report exists", async () => {
    const { db, run } = await seed();
    expect(await buildReportView(db, run.id)).toBeNull();
  });

  it("groups findings by code with affected URLs and worst severity first", async () => {
    const { db, run } = await seed();
    const f = (code: string, severity: string, url: string | null) => ({
      runId: run.id, code, category: "onPage", severity, url, message: `msg ${code}`, evidence: {},
    });
    await db.insert(findings).values([
      f("title_missing", "medium", "https://example.com/a"),
      f("title_missing", "high", "https://example.com/b"),
      f("title_missing", "high", "https://example.com/b"),
      f("no_https", "critical", null),
    ]);
    await db.insert(auditReports).values({
      runId: run.id, score: null, partial: true,
      categoryScores: { technical: null, content: null, onPage: 50, schema: null, performance: null, aiReadiness: null, images: null },
      businessType: "SaaS", actionPlan: [],
      notMeasured: [{ category: "schema", reason: "Not measured" }],
    });
    const view = await buildReportView(db, run.id);
    expect(view?.score).toBeNull();
    expect(view?.blocked).toBe(false);
    expect(view?.domain).toBe("example.com");
    expect(view?.findingGroups.map((g) => g.code)).toEqual(["no_https", "title_missing"]);
    const title = view!.findingGroups[1];
    expect(title).toMatchObject({ severity: "high", occurrences: 3 });
    expect(title.urls).toEqual(["https://example.com/a", "https://example.com/b"]);
  });
});

describe("getOwnedRun", () => {
  it("returns the run only to its owner", async () => {
    const { db, run } = await seed("acct_1");
    expect((await getOwnedRun(db, run.id, "acct_1"))?.status).toBe("succeeded");
    expect(await getOwnedRun(db, run.id, "acct_2")).toBeNull();
    expect(await getOwnedRun(db, "not-a-uuid", "acct_1")).toBeNull();
  });
});
