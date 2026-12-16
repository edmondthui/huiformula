import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VerifyPanel } from "@/components/verify-panel";

const send = vi.fn<(o: { email: string; callbackURL: string }) => Promise<{ data: null; error: null }>>(async () => ({ data: null, error: null }));
vi.mock("@/lib/auth/client", () => ({ authClient: { sendVerificationEmail: (o: { email: string; callbackURL: string }) => send(o) } }));
let search = new URLSearchParams();
vi.mock("next/navigation", () => ({ useSearchParams: () => search }));

beforeEach(() => {
  send.mockClear();
  search = new URLSearchParams();
});

const resend = async () => {
  render(<VerifyPanel />);
  await userEvent.click(screen.getByRole("button", { name: "Resend the email" }));
};

describe("VerifyPanel resend", () => {
  it("a resent verification email for a sign-up with next=/shopify/link returns to /shopify/link", async () => {
    search = new URLSearchParams({ email: "m@example.com", next: "/shopify/link" });
    await resend();
    expect(send).toHaveBeenCalledWith({ email: "m@example.com", callbackURL: "/shopify/link" });
  });

  it("a non-relative next falls back to /dashboard", async () => {
    search = new URLSearchParams({ email: "m@example.com", next: "https://evil.example" });
    await resend();
    expect(send).toHaveBeenCalledWith({ email: "m@example.com", callbackURL: "/dashboard" });
  });

  it("the audit url still wins over next", async () => {
    search = new URLSearchParams({ email: "m@example.com", url: "example.com", next: "/shopify/link" });
    await resend();
    expect(send).toHaveBeenCalledWith({ email: "m@example.com", callbackURL: "/start?url=example.com" });
  });
});
