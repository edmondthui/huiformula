import { escapeHtml } from "@/lib/daily/notify";

export type Email = { to: string; subject: string; html: string };

/** Where billing alerts for the operator go. */
export function adminAlertRecipient(): string {
  return process.env.EMAIL_REPLY_TO?.trim() || "hello@huiformula.com";
}

function appBase(): string {
  return ((process.env.BETTER_AUTH_URL ?? "").trim() || "https://huiformula.com").replace(/\/$/, "");
}

/** Sent to the owner once per failure streak; the link goes to the billing page, which opens the Stripe Portal. */
export function paymentFailedEmail(to: string): Email {
  const link = `${appBase()}/dashboard/billing`;
  return {
    to,
    subject: "Your HUI payment didn't go through",
    html:
      `<p>Your latest HUI payment didn't go through. Stripe will retry the card over the next few days, and your sites keep running meanwhile.</p>` +
      `<p>To update your card, open <a href="${escapeHtml(link)}">your billing page</a>.</p>`,
  };
}

/** Operator alert for disputes, refunds and early fraud warnings. No access change is made automatically. */
export function chargeAlertEmail(args: { eventType: string; chargeId: string | null; accountId: string | null; objectId: string }): Email {
  const row = (k: string, v: string) => `<li>${escapeHtml(k)}: ${escapeHtml(v)}</li>`;
  return {
    to: adminAlertRecipient(),
    subject: `HUI billing alert: ${args.eventType}`,
    html:
      `<p>Stripe sent <strong>${escapeHtml(args.eventType)}</strong>. Access was not changed; review it in the Stripe Dashboard.</p>` +
      `<ul>${row("Charge", args.chargeId ?? "unknown")}${row("Account", args.accountId ?? "not linked")}${row("Object", args.objectId)}</ul>`,
  };
}
