import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { gscConnections, sites } from "@/lib/db/schema";
import { listVerifiedProperties } from "@/lib/gsc/properties";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("GSC_GOOGLE_CLIENT_ID", "cid");
  vi.stubEnv("GSC_GOOGLE_CLIENT_SECRET", "csecret");
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://example.com", domain: "example.com" }).returning();
  siteId = s.id;
  await db.insert(gscConnections).values({ siteId, accountId: "acct", googleEmail: "g@example.com", refreshTokenEnc: encryptSecret("refresh-tok") });
});
afterEach(() => vi.unstubAllEnvs());

const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;

describe("listVerifiedProperties", () => {
  it("lists verified properties using a fresh access token, never an unverified one", async () => {
    const calls: string[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.includes("oauth2.googleapis.com")) return json({ access_token: "at" });
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer at");
      return json({ siteEntry: [{ siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" }, { siteUrl: "https://x.com/", permissionLevel: "siteUnverifiedUser" }] });
    });
    expect(await listVerifiedProperties(db, siteId, "acct", f)).toEqual(["sc-domain:example.com"]);
    expect(calls).toHaveLength(2);
  });

  it("returns null for a non-owner without calling Google", async () => {
    const f = vi.fn();
    expect(await listVerifiedProperties(db, siteId, "other", f)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});
