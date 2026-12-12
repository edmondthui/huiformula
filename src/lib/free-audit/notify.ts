import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { runs, sites, user } from "@/lib/db/schema";
import { sendEmail as defaultSend } from "@/lib/email/send";

type Send = (m: { to: string; subject: string; html: string }) => Promise<void>;

/**
 * Emails the owner of a FREE audit when it finishes (succeeded or failed). Best-effort:
 * never throws, so an email problem can never fail or retry the run. Paid runs are ignored.
 */
export async function notifyFreeAuditFinished(
  db: Db,
  runId: string,
  outcome: "succeeded" | "failed",
  send: Send = defaultSend,
): Promise<void> {
  try {
    const [row] = await db
      .select({ mode: runs.mode, email: user.email })
      .from(runs)
      .innerJoin(sites, eq(sites.id, runs.siteId))
      .innerJoin(user, eq(user.id, sites.accountId))
      .where(eq(runs.id, runId));
    if (!row || row.mode !== "free") return;
    const base = (process.env.BETTER_AUTH_URL ?? "").replace(/\/$/, "");
    const link = `${base}/audits/${runId}`;
    await send(
      outcome === "succeeded"
        ? { to: row.email, subject: "Your HUI audit is ready", html: `<p>Your HUI audit is ready. <a href="${link}">View your report</a>.</p>` }
        : { to: row.email, subject: "Your HUI audit could not be completed", html: `<p>We could not complete your HUI audit. <a href="${link}">See details</a>.</p>` },
    );
  } catch {
    // Best-effort by design.
  }
}
