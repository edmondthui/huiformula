import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthForm } from "@/components/auth-form";

const push = vi.fn();
const signUpEmail = vi.fn<(o: { email: string; password: string; name: string; callbackURL: string }) => Promise<{ data: object; error: null }>>(async () => ({ data: {}, error: null }));
const social = vi.fn<(o: { provider: string; callbackURL: string }) => Promise<{ data: null; error: null }>>(async () => ({ data: null, error: null }));
vi.mock("@/lib/auth/client", () => ({
  authClient: {
    signIn: { social: (o: { provider: string; callbackURL: string }) => social(o) },
    signUp: { email: (o: { email: string; password: string; name: string; callbackURL: string }) => signUpEmail(o) },
  },
}));
let search = new URLSearchParams();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), useSearchParams: () => search }));

beforeEach(() => {
  social.mockClear();
  push.mockClear();
  signUpEmail.mockClear();
  search = new URLSearchParams();
});

describe("AuthForm Google sign-in (R19)", () => {
  it("is hidden when the server says Google is not configured", () => {
    render(<AuthForm mode="sign-in" googleEnabled={false} />);
    expect(screen.queryByRole("button", { name: /google/i })).toBeNull();
  });

  it("signs in with Google, returning to the audit auto-request page", async () => {
    search = new URLSearchParams({ url: "example.com" });
    render(<AuthForm mode="sign-up" googleEnabled />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(social).toHaveBeenCalledWith({ provider: "google", callbackURL: "/start?url=example.com" });
  });

  it("never passes an unsafe next to Google's callbackURL", async () => {
    search = new URLSearchParams({ next: "//evil.example/x" });
    render(<AuthForm mode="sign-in" googleEnabled />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(social).toHaveBeenCalledWith({ provider: "google", callbackURL: "/dashboard" });
  });

  it("lands on the dashboard by default, and a safe next still wins", async () => {
    render(<AuthForm mode="sign-in" googleEnabled />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(social).toHaveBeenLastCalledWith({ provider: "google", callbackURL: "/dashboard" });
    cleanup();
    search = new URLSearchParams({ next: "/sites/abc" });
    render(<AuthForm mode="sign-in" googleEnabled />);
    await userEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    expect(social).toHaveBeenLastCalledWith({ provider: "google", callbackURL: "/sites/abc" });
  });
});

describe("AuthForm legal consent", () => {
  it("shows terms and privacy links on sign-up and sign-in, with or without Google", () => {
    for (const mode of ["sign-up", "sign-in"] as const) {
      for (const googleEnabled of [false, true]) {
        const { unmount, container } = render(<AuthForm mode={mode} googleEnabled={googleEnabled} />);
        expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/terms");
        expect(screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href")).toBe("/privacy");
        expect(container.textContent).toContain(googleEnabled ? "By continuing with Google or email, you agree" : "By continuing, you agree");
        unmount();
      }
    }
  });

  it("puts the consent line outside the email form, so it also covers the Google button", () => {
    render(<AuthForm mode="sign-up" googleEnabled />);
    expect(screen.getByText(/you agree to the/).closest("form")).toBeNull();
  });
});

describe("AuthForm sign-up with next", () => {
  it("sends the verify page the next path, so a resent email returns there too", async () => {
    search = new URLSearchParams({ next: "/shopify/link" });
    render(<AuthForm mode="sign-up" />);
    await userEvent.type(screen.getByLabelText("Email"), "m@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "a-long-password-1");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(signUpEmail).toHaveBeenCalledWith(expect.objectContaining({ callbackURL: "/shopify/link" }));
    expect(push).toHaveBeenCalledWith(`/verify?email=${encodeURIComponent("m@example.com")}&next=${encodeURIComponent("/shopify/link")}`);
  });
});
