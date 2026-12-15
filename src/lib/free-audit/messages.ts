/** User-facing copy for each free-audit denial reason returned by POST /api/free-audit. */
export const DENIAL_MESSAGE: Record<string, string> = {
  domain_used: "This site already had its free HUI audit.",
  account_used: "Your account already used its free audit.",
  ip_limit: "Too many free audits from your network today. Try again tomorrow.",
  email_unverified: "Verify your email address first, then your free audit will start.",
  invalid_url: "That does not look like a website address HUI can audit.",
  captcha_failed: "HUI could not confirm you are a person. Try again.",
  captcha_unavailable: "HUI's security check is not responding right now. Try again in a few minutes.",
};

/** Where a user re-requests a free audit after a failed / no-evidence run released its claim (R17). */
export function freeAuditAgainHref(siteUrl: string): string {
  return `/?url=${encodeURIComponent(siteUrl)}`;
}

export const FREE_AUDIT_AGAIN_TEXT = "You can request a new free audit for this site";
