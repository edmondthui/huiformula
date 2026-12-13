import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { notifyDailyOutcome } from "@/lib/daily/notify";
import type { DailyReadout } from "@/lib/daily/readout-types";
import type { Db } from "@/lib/db/client";
import { dailyReadouts, gscConnections, runs, sites, user, type RunUsage } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
type Msg = { to: string; subject: string; html: string };
let send: Mock<(m: Msg) => Promise<void>>;
const usage: RunUsage = { fetches: 5, notModified: 1, bytes: 10, gscCalls: 0, psiCalls: 0, emails: 0, durationMs: 9 };
const FAILED_COPY = "Audit did not complete";

beforeEach(async () => {
  process.env.BETTER_AUTH_URL = "https://hui.test/";
  db = await createTestDb();
  send = vi.fn<(m: Msg) => Promise<void>>().mockResolvedValue(undefined);
  await db.insert(user).values({ id: "u1", name: "A", email: "owner@x.co", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "u1", url: "https://example.com", domain: "exa<mple>.com" }).returning();
  siteId = s.id;
});

let day = 0;
async function addRun(status: "succeeded" | "failed", readout?: Partial<DailyReadout>, over: Partial<typeof runs.$inferInsert> = {}) {
  day += 1;
  const localDate = `2026-12-${String(day).padStart(2, "0")}`;
  const [r] = await db
    .insert(runs)
    .values({
      siteId, type: "daily", mode: "paid", tokenBudget: 0, status, localDate,
      usage: status === "succeeded" ? usage : null,
      error: status === "failed" ? FAILED_COPY : null,
      internalError: status === "failed" ? "SECRET internal detail" : null,
      ...over,
    })
    .returning();
  if (readout) {
    const data = {
      localDate, full: false, baseline: false, reachability: "ok", changes: [], regressions: [],
      checks: { newFindings: [], resolvedCodes: [], keys: [] }, gsc: null, gscNotMeasured: null, notMeasured: [],
      ...readout,
    };
    await db.insert(dailyReadouts).values({ runId: r.id, siteId, data });
  }
  return r;
}
const notify = (id: string) => notifyDailyOutcome(db, id, () => new Date("2026-12-13T10:00:00Z"), send);
const change = (url: string) => ({ url, kind: "status_error", before: 200, after: 500, regression: true }) as never;
const finding = (severity: string, message: string) => ({ code: "c", category: "technical", severity, url: "https://example.com/a", message, evidence: {} }) as never;
const emails = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0].usage?.emails;

describe("failed runs", () => {
  it("emails once with the fixed copy (never internal_error), sets the marker, counts the send", async () => {
    const r = await addRun("failed");
    expect(await notify(r.id)).toBe("sent");
    expect(send).toHaveBeenCalledOnce();
    const m = send.mock.calls[0][0];
    expect(m.to).toBe("owner@x.co");
    expect(m.subject).toBe("HUI couldn't check exa<mple>.com today");
    expect(m.html).toContain(FAILED_COPY);
    expect(m.html).not.toContain("SECRET");
    expect(m.html).toContain("exa&lt;mple&gt;.com");
    expect(m.html).toContain(`https://hui.test/sites/${siteId}`);
    expect((await db.select().from(sites))[0].dailyFailureNotifiedAt).not.toBeNull();
    expect(await emails(r.id)).toBe(1);
  });

  it("two failures in a row send one email; success then failure sends again", async () => {
    expect(await notify((await addRun("failed")).id)).toBe("sent");
    expect(await notify((await addRun("failed")).id)).toBe("skipped");
    expect(send).toHaveBeenCalledTimes(1);
    // The pipeline resets the marker on success.
    await db.update(sites).set({ dailyFailureNotifiedAt: null }).where(eq(sites.id, siteId));
    expect(await notify((await addRun("failed")).id)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("succeeded runs", () => {
  it("no regressions → skipped, no sendEmail call", async () => {
    const r = await addRun("succeeded", { checks: { newFindings: [finding("medium", "meh"), finding("low", "meh")], resolvedCodes: [], keys: [] } });
    expect(await notify(r.id)).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(await emails(r.id)).toBe(0);
  });

  it("regressions and critical/high findings: '{n} problems found', max 10 listed, escaped, link", async () => {
    const regs = Array.from({ length: 11 }, (_, i) => change(`https://example.com/p${i}`));
    const r = await addRun("succeeded", { regressions: regs, checks: { newFindings: [finding("critical", "<b>bad</b>"), finding("low", "ignore")], resolvedCodes: [], keys: [] } });
    expect(await notify(r.id)).toBe("sent");
    const m = send.mock.calls[0][0];
    expect(m.subject).toBe("12 problems found on exa<mple>.com");
    expect(m.html.match(/<li>/g)).toHaveLength(10);
    expect(m.html).toContain("and 2 more");
    expect(m.html).not.toContain("ignore");
    expect(m.html).toContain(`https://hui.test/sites/${siteId}`);
    expect(await emails(r.id)).toBe(1);
  });

  it("escapes finding text", async () => {
    const r = await addRun("succeeded", { checks: { newFindings: [finding("high", "<script>x</script>")], resolvedCodes: [], keys: [] } });
    await notify(r.id);
    expect(send.mock.calls[0][0].html).toContain("&lt;script&gt;");
    expect(send.mock.calls[0][0].html).not.toContain("<script>");
  });

  it("unreachable emails; blocked does not", async () => {
    expect(await notify((await addRun("succeeded", { reachability: "blocked" })).id)).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(await notify((await addRun("succeeded", { reachability: "unreachable" })).id)).toBe("sent");
    const m = send.mock.calls[0][0];
    expect(m.subject).toBe("HUI couldn't reach exa<mple>.com today");
    expect(m.html).toContain("could not be reached during today's check");
    expect(m.html).toContain(`/sites/${siteId}`);
  });
});

describe("revoked Search Console", () => {
  const conn = () => db.insert(gscConnections).values({ siteId, accountId: "u1", googleEmail: "g@x.co", refreshTokenEnc: "enc", status: "revoked" });
  it("emails once, gated by revokedNotifiedAt", async () => {
    await conn();
    expect(await notify((await addRun("succeeded", {})).id)).toBe("sent");
    expect(send.mock.calls[0][0].subject).toBe("HUI lost Search Console access to exa<mple>.com");
    expect((await db.select().from(gscConnections))[0].revokedNotifiedAt).not.toBeNull();
    expect(await notify((await addRun("succeeded", {})).id)).toBe("skipped");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("combines with regressions into ONE email and sets every marker", async () => {
    await conn();
    const r = await addRun("succeeded", { regressions: [change("https://example.com/a")] });
    expect(await notify(r.id)).toBe("sent");
    expect(send).toHaveBeenCalledOnce();
    const m = send.mock.calls[0][0];
    expect(m.subject).toBe("1 problems found on exa<mple>.com");
    expect(m.html).toContain("Search Console access");
    expect((await db.select().from(gscConnections))[0].revokedNotifiedAt).not.toBeNull();
    expect(await emails(r.id)).toBe(1);
  });
});

describe("exactly once", () => {
  it("a second call for the same run (e.g. onFailure after run) sends nothing", async () => {
    const r = await addRun("succeeded", { regressions: [change("https://example.com/a")] });
    expect(await notify(r.id)).toBe("sent");
    expect(await notify(r.id)).toBe("skipped");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await emails(r.id)).toBe(1);
  });

  it("concurrent calls send once", async () => {
    const r = await addRun("succeeded", { regressions: [change("https://example.com/a")] });
    const out = await Promise.all([notify(r.id), notify(r.id)]);
    expect(out.sort()).toEqual(["sent", "skipped"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a failed send releases every claim so a later call can retry", async () => {
    await db.insert(gscConnections).values({ siteId, accountId: "u1", googleEmail: "g@x.co", refreshTokenEnc: "enc", status: "revoked" });
    const r = await addRun("succeeded", {});
    send.mockRejectedValueOnce(new Error("boom"));
    await expect(notify(r.id)).rejects.toThrow("boom");
    expect((await db.select().from(gscConnections))[0].revokedNotifiedAt).toBeNull();
    expect(await notify(r.id)).toBe("sent");
  });

  it("queued/running runs and a missing BETTER_AUTH_URL send nothing", async () => {
    const [q] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, status: "running", localDate: "2026-11-01" }).returning();
    expect(await notify(q.id)).toBe("skipped");
    const f = await addRun("failed");
    delete process.env.BETTER_AUTH_URL;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await notify(f.id)).toBe("skipped");
    warn.mockRestore();
    expect(send).not.toHaveBeenCalled();
  });
});
