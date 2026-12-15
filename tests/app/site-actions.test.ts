import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { gscConnections, gscDailyTotals, gscWindows, sites } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: { id: "acct" } as { id: string } | null, list: [] as string[] }));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/gsc/properties", () => ({
  listVerifiedProperties: async (_db: unknown, siteId: string, accountId: string) => {
    const [s] = await (state.db as Db).select().from(sites).where(eq(sites.id, siteId));
    return s && s.accountId === accountId ? state.list : null;
  },
}));

import { selectGscProperty } from "@/app/(app)/sites/[siteId]/actions";

let db: Db;
let siteId: string;
const form = (property: string) => {
  const f = new FormData();
  f.set("siteId", siteId);
  f.set("property", property);
  return f;
};
const saved = async () => (await db.select().from(gscConnections))[0].property;

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct" };
  state.list = ["sc-domain:example.com"];
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com" }).returning();
  siteId = s.id;
  await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "g@example.com", refreshTokenEnc: "x" });
});

describe("selectGscProperty", () => {
  it("non-owner gets notFound and nothing is saved", async () => {
    state.user = { id: "intruder" };
    await expect(selectGscProperty(form("sc-domain:example.com"))).rejects.toThrow("NOT_FOUND");
    expect(await saved()).toBeNull();
  });

  it("a property not in Google's fresh list redirects to ?gsc=error and saves nothing", async () => {
    await expect(selectGscProperty(form("sc-domain:evil.com"))).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings?gsc=error`);
    expect(await saved()).toBeNull();
  });

  it("a listed property is saved and redirects to ?gsc=connected", async () => {
    await expect(selectGscProperty(form("sc-domain:example.com"))).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings?gsc=connected`);
    expect(await saved()).toBe("sc-domain:example.com");
  });

  describe("stored GSC data", () => {
    const seed = async () => {
      await db.insert(gscDailyTotals).values({ siteId, date: "2026-12-01", clicks: 1, impressions: 2, ctr: 0.5, position: 3 });
      await db.insert(gscWindows).values({ siteId, window: "current", startDate: "2026-11-01", endDate: "2026-11-28", rows: [] });
    };
    const count = async () => (await db.select().from(gscDailyTotals)).length + (await db.select().from(gscWindows)).length;

    it("is deleted when the property changes", async () => {
      await db.update(gscConnections).set({ property: "https://example.com/" });
      await seed();
      await expect(selectGscProperty(form("sc-domain:example.com"))).rejects.toThrow("REDIRECT");
      expect(await saved()).toBe("sc-domain:example.com");
      expect(await count()).toBe(0);
    });

    it("is kept when the same property is re-selected", async () => {
      await db.update(gscConnections).set({ property: "sc-domain:example.com" });
      await seed();
      await expect(selectGscProperty(form("sc-domain:example.com"))).rejects.toThrow("REDIRECT");
      expect(await count()).toBe(2);
    });
  });
});
