import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.fn<(payload: Record<string, unknown>) => Promise<{ error: null }>>(async () => ({ error: null }));
vi.mock("resend", () => ({ Resend: class { emails = { send }; } }));

import { sendEmail } from "@/lib/email/send";

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EMAIL_FROM", "HUI <hello@huiformula.com>");
  send.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("sendEmail reply-to", () => {
  it("sets replyTo from EMAIL_REPLY_TO", async () => {
    vi.stubEnv("EMAIL_REPLY_TO", "help@example.com");
    await sendEmail({ to: "a@b.co", subject: "s", html: "h" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ replyTo: "help@example.com" }));
  });

  it.each(["", "  "])("omits replyTo when unset/blank (%j)", async (v) => {
    vi.stubEnv("EMAIL_REPLY_TO", v);
    await sendEmail({ to: "a@b.co", subject: "s", html: "h" });
    expect(send.mock.calls[0]![0]).not.toHaveProperty("replyTo");
  });
});
