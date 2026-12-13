import { and, eq, isNull, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites, user } from "@/lib/db/schema";
import { sendEmail as defaultSend } from "@/lib/email/send";

type Send = (m: { to: string; subject: string; html: string }) => Promise<void>;

/**
 * Emails the owner of a free or beta audit once it has finished. Reads the run's real status (the
 * message depends on the DB, not the caller), sends nothing while the run is queued/running,
 * and at most once per run (atomic `notified_at` claim). Best-effort: never throws, so an
 * email problem can never fail or retry the run. Paid runs are ignored.
 */
export async function notifyFreeAuditFinished(db: Db, runId: string, send: Send = defaultSend): Promise<void> {
  try {
    const [row] = await db
      .select({ mode: runs.mode, status: runs.status, email: user.email })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .innerJoin(user, eq(user.id, sites.accountId))
      .where(eq(runs.id, runId));
    if (!row || (row.mode !== "free" && row.mode !== "beta") || (row.status !== "succeeded" && row.status !== "failed")) return;

    // Without an absolute base URL the link would be relative (useless in an email): skip, and
    // leave notified_at unset so a later call with the env configured can still send.
    const base = (process.env.BETTER_AUTH_URL ?? "").trim().replace(/\/$/, "");
    if (!base) {
      console.warn("BETTER_AUTH_URL is not set; skipping the free-audit email");
      return;
    }

    const claimed = await db
      .update(runs)
      .set({ notifiedAt: new Date() })
      .where(and(eq(runs.id, runId), isNull(runs.notifiedAt), inArray(runs.status, ["succeeded", "failed"])))
      .returning({ id: runs.id });
    if (claimed.length === 0) return; // already notified (or status changed)

    const link = `${base}/audits/${runId}`;
    try {
      await send(
        row.status === "succeeded"
          ? { to: row.email, subject: "Your HUI audit is ready", html: `<p>Your HUI audit is ready. <a href="${link}">View your report</a>.</p>` }
          : { to: row.email, subject: "Your HUI audit could not be completed", html: `<p>We could not complete your HUI audit. <a href="${link}">See details</a>.</p>` },
      );
    } catch (err) {
      // Release the claim so a later call may retry the send.
      await db.update(runs).set({ notifiedAt: null }).where(eq(runs.id, runId));
      throw err;
    }
  } catch {
    // Best-effort by design.
  }
}
