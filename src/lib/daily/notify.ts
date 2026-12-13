import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { dailyReadouts, gscConnections, runs, sites, user, type RunUsage } from "@/lib/db/schema";
import { sendEmail as defaultSend } from "@/lib/email/send";
import type { DailyReadout } from "./readout-types";

type Send = (m: { to: string; subject: string; html: string }) => Promise<void>;

const MAX_ITEMS = 10;

export const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

interface Section {
  kind: "failed" | "unreachable" | "problems" | "revoked";
  subject: string;
  html: string;
}

function problemItems(readout: DailyReadout): string[] {
  const regressions = readout.regressions.map((c) => `${c.kind.replace(/_/g, " ")}: ${c.url}`);
  const findings = readout.checks.newFindings
    .filter((f) => f.severity === "critical" || f.severity === "high")
    .map((f) => (f.url ? `${f.message} (${f.url})` : f.message));
  return [...regressions, ...findings];
}

/**
 * Emails the site owner about a finished daily run, but only for things that need attention:
 * a new failure streak, regressions / critical-or-high new findings, an unreachable site
 * (R13; "blocked" never emails) and a newly revoked Search Console connection. Several reasons
 * for one run go into ONE email. Exactly once per run (atomic `runs.notified_at` claim), which
 * is also once per site per local date because a site has one daily run per local date.
 * Per-reason markers (`sites.daily_failure_notified_at`, `gsc_connections.revoked_notified_at`)
 * are claimed atomically too and all released if the send fails. Throws on a send error after
 * releasing the claims; callers swallow it.
 */
export async function notifyDailyOutcome(
  db: Db,
  runId: string,
  now: () => Date = () => new Date(),
  send: Send = defaultSend,
): Promise<"sent" | "skipped"> {
  const [row] = await db
    .select({
      status: runs.status,
      type: runs.type,
      error: runs.error,
      notifiedAt: runs.notifiedAt,
      siteId: sites.id,
      domain: sites.domain,
      failureNotifiedAt: sites.dailyFailureNotifiedAt,
      email: user.email,
    })
    .from(runs)
    .innerJoin(sites, eq(sites.id, runs.siteId))
    .innerJoin(user, eq(user.id, sites.accountId))
    .where(eq(runs.id, runId));
  if (!row || row.type !== "daily" || row.notifiedAt) return "skipped";
  if (row.status !== "succeeded" && row.status !== "failed") return "skipped";

  const base = (process.env.BETTER_AUTH_URL ?? "").trim().replace(/\/$/, "");
  if (!base) {
    console.warn("BETTER_AUTH_URL is not set; skipping the daily email");
    return "skipped";
  }
  const domain = escapeHtml(row.domain);
  const link = `${base}/sites/${row.siteId}`;
  const linkHtml = `<p><a href="${escapeHtml(link)}">Open ${domain} in HUI</a></p>`;

  const sections: Section[] = [];
  let wantFailure = false;
  let wantRevoked = false;

  if (row.status === "failed") {
    if (!row.failureNotifiedAt) {
      wantFailure = true;
      sections.push({
        kind: "failed",
        subject: `HUI couldn't check ${row.domain} today`,
        html: `<p>HUI couldn't check ${domain} today.</p><p>${escapeHtml(row.error ?? "The daily check did not complete")}</p>`,
      });
    }
  } else {
    const [ro] = await db.select({ data: dailyReadouts.data }).from(dailyReadouts).where(eq(dailyReadouts.runId, runId));
    const readout = ro?.data as DailyReadout | undefined;
    if (readout?.reachability === "unreachable") {
      sections.push({
        kind: "unreachable",
        subject: `HUI couldn't reach ${row.domain} today`,
        html: `<p>The site ${domain} could not be reached during today's check.</p>`,
      });
    }
    if (readout) {
      const items = problemItems(readout);
      if (items.length > 0) {
        const shown = items.slice(0, MAX_ITEMS).map((i) => `<li>${escapeHtml(i)}</li>`).join("");
        const more = items.length > MAX_ITEMS ? `<p>and ${items.length - MAX_ITEMS} more.</p>` : "";
        sections.push({
          kind: "problems",
          subject: `${items.length} problems found on ${row.domain}`,
          html: `<p>${items.length} problems found on ${domain}:</p><ul>${shown}</ul>${more}`,
        });
      }
    }
    const [conn] = await db
      .select({ status: gscConnections.status, revokedNotifiedAt: gscConnections.revokedNotifiedAt })
      .from(gscConnections)
      .where(eq(gscConnections.siteId, row.siteId));
    if (conn?.status === "revoked" && !conn.revokedNotifiedAt) {
      wantRevoked = true;
      sections.push({
        kind: "revoked",
        subject: `HUI lost Search Console access to ${row.domain}`,
        html: `<p>Search Console access for ${domain} was revoked, so rankings are no longer being measured. Reconnect it from the site page.</p>`,
      });
    }
  }
  if (sections.length === 0) return "skipped";

  // Exactly-once per run.
  const at = now();
  const claimed = await db
    .update(runs)
    .set({ notifiedAt: at })
    .where(and(eq(runs.id, runId), isNull(runs.notifiedAt)))
    .returning({ id: runs.id });
  if (claimed.length === 0) return "skipped";

  const release = async (failure: boolean, revoked: boolean) => {
    await db.update(runs).set({ notifiedAt: null }).where(eq(runs.id, runId));
    if (failure) await db.update(sites).set({ dailyFailureNotifiedAt: null }).where(eq(sites.id, row.siteId));
    if (revoked) await db.update(gscConnections).set({ revokedNotifiedAt: null }).where(eq(gscConnections.siteId, row.siteId));
  };

  // Claim the per-reason markers; a reason whose marker was taken concurrently drops out.
  let gotFailure = false;
  let gotRevoked = false;
  if (wantFailure) {
    gotFailure = (await db.update(sites).set({ dailyFailureNotifiedAt: at }).where(and(eq(sites.id, row.siteId), isNull(sites.dailyFailureNotifiedAt))).returning({ id: sites.id })).length > 0;
  }
  if (wantRevoked) {
    gotRevoked =
      (await db
        .update(gscConnections)
        .set({ revokedNotifiedAt: at })
        .where(and(eq(gscConnections.siteId, row.siteId), eq(gscConnections.status, "revoked"), isNull(gscConnections.revokedNotifiedAt)))
        .returning({ id: gscConnections.id })).length > 0;
  }
  const active = sections.filter((s) => (s.kind === "failed" ? gotFailure : s.kind === "revoked" ? gotRevoked : true));
  if (active.length === 0) {
    await release(false, false);
    return "skipped";
  }

  const html = active.map((s) => s.html).join("") + linkHtml;
  try {
    await send({ to: row.email, subject: active[0].subject, html });
  } catch (err) {
    await release(gotFailure, gotRevoked);
    throw err;
  }

  // Count the send. Failed runs have no usage yet: start from zeros (only `emails` is real).
  const zero: RunUsage = { fetches: 0, notModified: 0, bytes: 0, gscCalls: 0, psiCalls: 0, emails: 0, durationMs: 0 };
  await db
    .update(runs)
    .set({ usage: sql`jsonb_set(coalesce(${runs.usage}, ${JSON.stringify(zero)}::jsonb), '{emails}', to_jsonb(coalesce((${runs.usage}->>'emails')::int, 0) + 1))` })
    .where(eq(runs.id, runId));
  return "sent";
}
