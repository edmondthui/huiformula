import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); }, useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/(app)/account/actions", () => ({ deleteMyAccount: async () => ({}) }));

import { AccountContent } from "@/components/account/account-content";

const SHOPIFY_SENTENCE = /Also remove HUI under Apps in your Shopify admin\./;
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  await db.insert(user).values({ id: "acct", name: "Me", email: "me@example.com", emailVerified: true });
});

describe("/account: Delete account copy", () => {
  it("an account without Shopify isn't told to remove a Shopify app", async () => {
    await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" });
    render(await AccountContent());
    expect(screen.getByText(/This cancels any plan right away, whether it is billed by card or through Shopify/)).toBeTruthy();
    expect(screen.getByText(/permanently deletes your sites/)).toBeTruthy();
    expect(screen.queryByText(SHOPIFY_SENTENCE)).toBeNull();
  });

  it("an account with a Shopify connection (even a disconnected one) is told to remove the app in Shopify", async () => {
    const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "disconnected", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    render(await AccountContent());
    expect(screen.getByText(SHOPIFY_SENTENCE)).toBeTruthy();
  });

  it("another account's Shopify store doesn't count", async () => {
    await db.insert(user).values({ id: "other", name: "O", email: "o@example.com", emailVerified: true });
    const [site] = await db.insert(sites).values({ accountId: "other", url: "https://shop.example/", domain: "shop.example" }).returning();
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    render(await AccountContent());
    expect(screen.queryByText(SHOPIFY_SENTENCE)).toBeNull();
  });
});
