/** User-facing copy for each free-audit denial reason returned by POST /api/free-audit. */
export const DENIAL_MESSAGE: Record<string, string> = {
  domain_used: "This site already had its free HUI audit.",
  account_used: "Your account already used its free audit.",
  ip_limit: "Too many free audits from your network today. Try again tomorrow.",
  email_unverified: "Verify your email address first, then your free audit will start.",
  invalid_url: "That does not look like a website address HUI can audit.",
};
