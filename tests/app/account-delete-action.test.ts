import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  deleteAccount: vi.fn<(db: unknown, userId: string) => Promise<{ deleted: boolean; gscTokensRevoked: number; subscriptionsCanceled: number }>>(
    async () => ({ deleted: true, gscTokensRevoked: 0, subscriptionsCanceled: 0 }),
  ),
  deletedCookies: [] as string[],
}));
vi.mock("@/lib/db/client", () => ({ db: {} }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ delete: (name: string) => state.deletedCookies.push(name) }),
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/account/delete", async (orig) => ({ ...(await orig<typeof import("@/lib/account/delete")>()), deleteAccount: state.deleteAccount }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));

import { ShopifyCancelNotConfirmed } from "@/lib/account/delete";
import { deleteMyAccount } from "@/app/(app)/account/actions";

function form(o: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
}

beforeEach(() => {
  state.user = { id: "me", email: "me@example.com", emailVerified: true };
  state.deleteAccount.mockClear();
  state.deletedCookies = [];
});

describe("deleteMyAccount", () => {
  it("requires a signed-in user", async () => {
    state.user = null;
    await expect(deleteMyAccount({}, form({ confirm: "DELETE" }))).rejects.toThrow("REDIRECT:/sign-in?next=%2Faccount");
    expect(state.deleteAccount).not.toHaveBeenCalled();
  });

  it("requires DELETE typed exactly", async () => {
    for (const confirm of ["", "delete", "DELETE "]) {
      expect(await deleteMyAccount({}, form({ confirm }))).toEqual({ error: "Type DELETE to confirm." });
    }
    expect(state.deleteAccount).not.toHaveBeenCalled();
  });

  it("deletes only the signed-in user (ignoring any id in the form), clears the session cookies and goes home", async () => {
    await expect(deleteMyAccount({}, form({ confirm: "DELETE", userId: "someone-else" }))).rejects.toThrow("REDIRECT:/");
    expect(state.deleteAccount).toHaveBeenCalledTimes(1);
    expect(state.deleteAccount.mock.calls[0][1]).toBe("me");
    expect(state.deletedCookies).toContain("better-auth.session_token");
    expect(state.deletedCookies).toContain("__Secure-better-auth.session_token");
  });

  it("shows an error and keeps the session when deletion fails", async () => {
    state.deleteAccount.mockRejectedValueOnce(new Error("stripe down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await deleteMyAccount({}, form({ confirm: "DELETE" }));
    expect(res.error).toMatch(/Nothing was deleted/);
    expect(state.deletedCookies).toEqual([]);
    err.mockRestore();
  });

  it("names the store whose charge could not be cancelled", async () => {
    state.deleteAccount.mockRejectedValueOnce(new ShopifyCancelNotConfirmed("Store A"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await deleteMyAccount({}, form({ confirm: "DELETE" }))).toEqual({
      error: "HUI couldn't confirm that your plan in Store A was cancelled, so nothing was deleted. Try again in a minute. Or remove HUI under Apps in that store's Shopify admin, which ends the charge, then try again.",
    });
    expect(err.mock.calls.flat().join(" ")).toBe("account deletion failed: ShopifyCancelNotConfirmed");
    expect(state.deletedCookies).toEqual([]);
    err.mockRestore();
  });
});
