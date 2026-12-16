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

export type CustomerLinkConflictKind = "customer_linked_to_other_account" | "account_has_other_customer" | "metadata_account_differs";

const CONFLICT_TEXT: Record<CustomerLinkConflictKind, string> = {
  customer_linked_to_other_account: "A checkout finished with a Stripe customer that is already linked to a different account. The existing link was kept.",
  account_has_other_customer:
    "A subscription names an account that is already linked to a different Stripe customer. No second customer was linked and the subscription was not applied to the account.",
  metadata_account_differs: "A subscription's customer is linked to one account, but its metadata names another. It was applied to the customer's account.",
};

/** Operator alert when Stripe's customer and our account links disagree. Ids only: no names or emails. */
export function customerLinkAlertEmail(args: { kind: CustomerLinkConflictKind; eventId: string; eventType: string; accountIds: string[] }): Email {
  const row = (k: string, v: string) => `<li>${escapeHtml(k)}: ${escapeHtml(v)}</li>`;
  return {
    to: adminAlertRecipient(),
    subject: "HUI billing alert: customer link conflict",
    html:
      `<p>${escapeHtml(CONFLICT_TEXT[args.kind])} Review it in the Stripe Dashboard and fix the link by hand.</p>` +
      `<ul>${row("Accounts", args.accountIds.join(", "))}${row("Event", `${args.eventId} (${args.eventType})`)}</ul>`,
  };
}

/**
 * Operator alert: a second store of an account that already pays through Shopify had a charge
 * active, and HUI cancelled it with a prorated credit. Account id and the two shop domains only:
 * no email address, no token, no subscription id.
 */
export function shopifyDuplicateChargeAlertEmail(args: { accountId: string; billingShop: string; cancelledShop: string }): Email {
  const row = (k: string, v: string) => `<li>${escapeHtml(k)}: ${escapeHtml(v)}</li>`;
  return {
    to: adminAlertRecipient(),
    subject: "HUI billing alert: second Shopify charge cancelled",
    html:
      `<p>An account that already pays through one Shopify store had a HUI charge become active in another of its stores. HUI cancelled the second charge with a prorated credit and counts only the first. Check the store's billing in Shopify.</p>` +
      `<ul>${row("Account", args.accountId)}${row("Billing store", args.billingShop)}${row("Cancelled in", args.cancelledShop)}</ul>`,
  };
}
