import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthNavLink, SignInLink } from "@/components/auth-nav-link";

const getSessionUser = vi.fn();
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: (h: Headers) => getSessionUser(h) }));

// The async inner component is resolved by awaiting the element tree's inner child.
async function renderAuth(variant: "pill" | "menu") {
  const el = AuthNavLink({ variant });
  const inner = el.props.children;
  render(await (inner.type as (p: unknown) => Promise<React.ReactElement>)(inner.props));
}

beforeEach(() => getSessionUser.mockReset());

describe("AuthNavLink", () => {
  for (const variant of ["pill", "menu"] as const) {
    it(`${variant}: signed in shows Dashboard and no Sign in`, async () => {
      getSessionUser.mockResolvedValue({ id: "u", email: "a@b.c" });
      await renderAuth(variant);
      expect(screen.getByRole("link", { name: "Dashboard" }).getAttribute("href")).toBe("/dashboard");
      expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    });
    it(`${variant}: signed out shows Sign in and no Dashboard`, async () => {
      getSessionUser.mockResolvedValue(null);
      await renderAuth(variant);
      expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
      expect(screen.queryByRole("link", { name: "Dashboard" })).toBeNull();
    });
  }
  it("fallback is the static Sign in link", () => {
    render(<SignInLink variant="pill" />);
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
  });
});
