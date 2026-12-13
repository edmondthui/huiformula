import { Resend } from "resend";

/** Sends a transactional email via Resend. Env is read lazily so importing never requires it. */
export async function sendEmail(args: { to: string; subject: string; html: string }): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) throw new Error("Email is not configured");
  const replyTo = process.env.EMAIL_REPLY_TO?.trim();
  const { error } = await new Resend(apiKey).emails.send({
    from,
    to: args.to,
    subject: args.subject,
    html: args.html,
    ...(replyTo ? { replyTo } : {}),
  });
  if (error) throw new Error(`Email send failed: ${error.name}`);
}
