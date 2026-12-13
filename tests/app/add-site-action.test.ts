import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
const trigger = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
}));
vi.mock("@/lib/free-audit/enqueue", () => ({
  getDailyTokenCap: () => 10_000_000,
  enqueueAuditRunFromWeb: async (id: string) => { trigger(id); },
}));

import { addSite } from "@/app/dashboard/actions";

let db: Db;
const form = (url: string) => { const f = new FormData(); f.set("url", url); return f; };

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
});

describe("addSite action", () => {
  it("redirects a started add to the live progress page", async () => {
    await expect(addSite(form("example.com"))).rejects.toThrow(/^REDIRECT:\/audits\/[0-9a-f-]{36}$/);
    const [run] = await db.select().from(runs);
    expect(run!.mode).toBe("beta");
    expect(trigger).toHaveBeenCalledWith(run!.id);
  });

  it("signed out goes to sign-in and creates nothing", async () => {
    state.user = null;
    await expect(addSite(form("example.com"))).rejects.toThrow("REDIRECT:/sign-in");
    expect(await db.select().from(sites)).toHaveLength(0);
  });

  it("denials redirect to /dashboard?add=<reason>, with the existing site for already_added", async () => {
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(addSite(form("example.com"))).rejects.toThrow("REDIRECT:/dashboard?add=not_beta");
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    await expect(addSite(form("http://localhost"))).rejects.toThrow("REDIRECT:/dashboard?add=invalid_url");
    await expect(addSite(form("example.com"))).rejects.toThrow(/REDIRECT:\/audits/);
    const [site] = await db.select().from(sites);
    await expect(addSite(form("www.example.com"))).rejects.toThrow(`REDIRECT:/dashboard?add=already_added&site=${site!.id}`);
  });

  it("a missing url field is invalid_url", async () => {
    await expect(addSite(new FormData())).rejects.toThrow("REDIRECT:/dashboard?add=invalid_url");
  });
});
