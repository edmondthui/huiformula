import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { freeAuditClaims, platformSpendDaily, runs } from "@/lib/db/schema";
import { requestFreeAudit, mapUniqueViolation, FREE_TOKEN_BUDGET } from "@/lib/free-audit/gate";

const NOW = new Date("2026-12-12T10:00:00Z");
const CAP = 1_000_000;
const verified = (id: string) => ({ id, emailVerified: true });

let db: Db;
let enqueue: ReturnType<typeof vi.fn<(runId: string) => Promise<void>>>;

function ask(over: Partial<Parameters<typeof requestFreeAudit>[0]> = {}) {
  return requestFreeAudit({
    db,
    user: verified("u1"),
    rawUrl: "https://example.com",
    ip: "1.1.1.1",
    now: NOW,
    dailyTokenCap: CAP,
    enqueue,
    ...over,
  });
}

beforeEach(async () => {
  db = await createTestDb();
  enqueue = vi.fn(async () => {});
});

describe("requestFreeAudit", () => {
  it("unverified denied", async () => {
    const d = await ask({ user: { id: "u1", emailVerified: false } });
    expect(d).toEqual({ kind: "denied", reason: "email_unverified" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("invalid url denied", async () => {
    expect(await ask({ rawUrl: "http://localhost" })).toEqual({ kind: "denied", reason: "invalid_url" });
    expect(await ask({ rawUrl: "" })).toEqual({ kind: "denied", reason: "invalid_url" });
  });

  it("second claim for www./apex/https variants of same domain denied as domain_used", async () => {
    const first = await ask({ rawUrl: "example.com" });
    expect(first.kind).toBe("started");
    for (const [i, rawUrl] of ["https://www.example.com/", "http://example.com/about", "WWW.Example.com"].entries()) {
      expect(await ask({ user: verified(`other${i}`), rawUrl, ip: `9.9.9.${i}` })).toEqual({ kind: "denied", reason: "domain_used" });
    }
  });

  // NOTE: PGlite serializes transactions, so this is NOT a true race; the real UNIQUE mapping is tested below.
  it("same-domain claims issued together (serialized under PGlite): exactly one wins", async () => {
    const results = await Promise.all([
      ask({ user: verified("a"), ip: "2.2.2.1" }),
      ask({ user: verified("b"), ip: "2.2.2.2" }),
    ]);
    expect(results.filter((r) => r.kind === "started")).toHaveLength(1);
    expect(results.filter((r) => r.kind === "denied" && r.reason === "domain_used")).toHaveLength(1);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(1);
  });

  it("second claim by same user denied", async () => {
    await ask();
    expect(await ask({ rawUrl: "https://another-site.org" })).toEqual({ kind: "denied", reason: "account_used" });
  });

  it("4th claim from same IP in 24h denied; allowed after 24h", async () => {
    for (let i = 1; i <= 3; i++) {
      const d = await ask({ user: verified(`u${i}`), rawUrl: `site${i}.com` });
      expect(d.kind).toBe("started");
    }
    expect(await ask({ user: verified("u4"), rawUrl: "site4.com" })).toEqual({ kind: "denied", reason: "ip_limit" });
    const later = new Date(NOW.getTime() + 24 * 3600_000 + 1000);
    const d = await ask({ user: verified("u4"), rawUrl: "site4.com", now: later });
    expect(d.kind).toBe("started");
  });

  it("over daily cap -> queued and enqueue not called", async () => {
    const d = await ask({ dailyTokenCap: FREE_TOKEN_BUDGET - 1 });
    expect(d.kind).toBe("queued");
    expect(enqueue).not.toHaveBeenCalled();
    if (d.kind !== "queued") throw new Error("unreachable");
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run.status).toBe("queued");
    expect(run.mode).toBe("free");
    expect(await db.select().from(platformSpendDaily)).toHaveLength(0);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(1);
  });

  it("queued when existing spend plus budget exceeds the cap", async () => {
    await db.insert(platformSpendDaily).values({ day: "2026-12-12", tokens: CAP - FREE_TOKEN_BUDGET + 1 });
    expect((await ask()).kind).toBe("queued");
  });

  it("under cap -> started, enqueue called once, spend reserved", async () => {
    const d = await ask();
    expect(d.kind).toBe("started");
    if (d.kind !== "started") throw new Error("unreachable");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(d.runId);
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend).toEqual({ day: "2026-12-12", tokens: FREE_TOKEN_BUDGET });
    const [run] = await db.select().from(runs).where(eq(runs.id, d.runId));
    expect(run.tokenBudget).toBe(FREE_TOKEN_BUDGET);
  });

  // NOTE: serialized under PGlite; asserts the cap arithmetic, not true parallelism.
  it("starts issued together (serialized under PGlite) never exceed the cap", async () => {
    const cap = FREE_TOKEN_BUDGET * 2;
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => ask({ user: verified(`c${i}`), rawUrl: `conc${i}.com`, ip: `3.3.3.${i}`, dailyTokenCap: cap })),
    );
    expect(results.filter((r) => r.kind === "started")).toHaveLength(2);
    expect(results.filter((r) => r.kind === "queued")).toHaveLength(2);
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(cap);
  });

  it("enqueue failure releases the reservation and leaves the run queued", async () => {
    enqueue.mockRejectedValueOnce(new Error("boom"));
    const d = await ask();
    expect(d.kind).toBe("queued");
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(0);
  });

  describe("mapUniqueViolation with real Postgres violations", () => {
    async function seedClaim() {
      const d = await ask({ user: verified("first"), rawUrl: "dup.com", ip: "5.5.5.5" });
      const [claim] = await db.select().from(freeAuditClaims);
      return { d, claim: claim! };
    }
    const dup = (claim: typeof freeAuditClaims.$inferSelect, over: Partial<typeof freeAuditClaims.$inferInsert>) =>
      db.insert(freeAuditClaims).values({ userId: "x", domain: "x.com", ip: "1", runId: claim.runId, ...over });

    it("duplicate domain -> domain_used", async () => {
      const { claim } = await seedClaim();
      const err = await dup(claim, { domain: "dup.com" }).then(() => null, (e: unknown) => e);
      expect(err).not.toBeNull();
      expect(mapUniqueViolation(err)).toBe("domain_used");
    });
    it("duplicate user_id -> account_used", async () => {
      const { claim } = await seedClaim();
      const err = await dup(claim, { userId: "first" }).then(() => null, (e: unknown) => e);
      expect(err).not.toBeNull();
      expect(mapUniqueViolation(err)).toBe("account_used");
    });
    it("handles flat node-postgres shapes, a wrapped cause, and ignores other errors", () => {
      expect(mapUniqueViolation({ code: "23505", constraint: "free_audit_claims_user_id_active" })).toBe("account_used");
      expect(mapUniqueViolation({ code: "23505", constraint_name: "free_audit_claims_domain_active" })).toBe("domain_used");
      expect(mapUniqueViolation(new Error("wrapped", { cause: { code: "23505", detail: "Key (user_id)=(a) already exists." } }))).toBe("account_used");
      expect(mapUniqueViolation(new Error("other"))).toBeNull();
      expect(mapUniqueViolation({ code: "23503" })).toBeNull();
    });
    it("the constraint name decides before detail/message", () => {
      const domainIdx = { code: "23505", constraint: "free_audit_claims_domain_active", detail: "Key (domain)=(user_id.example) already exists." };
      expect(mapUniqueViolation(domainIdx)).toBe("domain_used");
    });
    it("the real violation names the new partial index", async () => {
      const { claim } = await seedClaim();
      const err = (await dup(claim, { userId: "first" }).then(() => null, (e: unknown) => e)) as { cause?: { constraint?: string } };
      expect(JSON.stringify(err?.cause ?? err)).toContain("free_audit_claims_user_id_active");
    });
  });
});
