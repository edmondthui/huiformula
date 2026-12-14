import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, gscConnections, runs, sites, user } from "@/lib/db/schema";
import { moveSite, planMoveSite } from "@/lib/dashboard/move-site";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
const mkUser = (id: string, email: string) => db.insert(user).values({ id, name: id, email });

beforeEach(async () => {
  db = await createTestDb();
  await mkUser("u-old", "Old@Example.com");
  await mkUser("u-new", "New@Example.com");
  const [s] = await db.insert(sites).values({ accountId: "u-old", url: "https://example.com", domain: "example.com" }).returning();
  siteId = s.id;
  await db.insert(gscConnections).values({ siteId, accountId: "u-old", googleEmail: "g@example.com", refreshTokenEnc: "enc" });
});

const owners = async () => ({
  site: (await db.select().from(sites).where(eq(sites.id, siteId)))[0].accountId,
  gsc: (await db.select().from(gscConnections).where(eq(gscConnections.siteId, siteId)))[0].accountId,
});

describe("moveSite", () => {
  it("moves the site and its GSC connection, matching the email case-insensitively", async () => {
    expect(await moveSite(db, siteId, "  nEW@example.COM ")).toEqual({ moved: true, from: "Old@Example.com", to: "New@Example.com" });
    expect(await owners()).toEqual({ site: "u-new", gsc: "u-new" });
  });
  it("moves a site that has no GSC connection", async () => {
    await db.delete(gscConnections);
    expect((await moveSite(db, siteId, "new@example.com")).moved).toBe(true);
    expect((await db.select().from(sites).where(eq(sites.id, siteId)))[0].accountId).toBe("u-new");
  });
  it("is a no-op when the target already owns it", async () => {
    expect(await moveSite(db, siteId, "old@example.com")).toEqual({ moved: false, from: "Old@Example.com", to: "Old@Example.com" });
    expect(await owners()).toEqual({ site: "u-old", gsc: "u-old" });
  });
  it("refuses an unknown site and writes nothing", async () => {
    await expect(moveSite(db, "00000000-0000-4000-8000-000000000000", "new@example.com")).rejects.toThrow(/No site/);
    expect(await owners()).toEqual({ site: "u-old", gsc: "u-old" });
  });
  it("refuses an unknown account and writes nothing", async () => {
    await expect(moveSite(db, siteId, "ghost@example.com")).rejects.toThrow(/No account/);
    expect(await owners()).toEqual({ site: "u-old", gsc: "u-old" });
  });
  it("rolls back the site update if the GSC update fails", async () => {
    await db.execute(`create or replace function fail_gsc() returns trigger as $$ begin raise exception 'boom'; end $$ language plpgsql`);
    await db.execute(`create trigger fail_gsc before update on gsc_connections for each row execute function fail_gsc()`);
    await expect(moveSite(db, siteId, "new@example.com")).rejects.toThrow();
    expect(await owners()).toEqual({ site: "u-old", gsc: "u-old" });
  });
  it("throws when the sites update matches no row, so the GSC connection cannot move alone", async () => {
    // A trigger that skips the row stands in for the owner changing between plan and update.
    await db.execute(`create or replace function skip_site() returns trigger as $$ begin return null; end $$ language plpgsql`);
    await db.execute(`create trigger skip_site before update on sites for each row execute function skip_site()`);
    await expect(moveSite(db, siteId, "new@example.com")).rejects.toThrow(/changed owner/);
    expect(await owners()).toEqual({ site: "u-old", gsc: "u-old" });
  });
  it("leaves free_audit_claims alone (it records who claimed the free audit)", async () => {
    const [run] = await db.insert(runs).values({ siteId, type: "audit", mode: "free", tokenBudget: 1 }).returning();
    await db.insert(freeAuditClaims).values({ userId: "u-old", domain: "example.com", ip: "1.2.3.4", runId: run.id });
    await moveSite(db, siteId, "new@example.com");
    expect((await db.select().from(freeAuditClaims))[0].userId).toBe("u-old");
  });
});

describe("planMoveSite", () => {
  it("reports (unknown) when the current owner has no user row", async () => {
    await db.update(sites).set({ accountId: "ghost" }).where(eq(sites.id, siteId));
    const plan = await planMoveSite(db, siteId, "new@example.com");
    expect(plan).toMatchObject({ domain: "example.com", from: "(unknown)", to: "New@Example.com", fromId: "ghost", toId: "u-new" });
  });
});
