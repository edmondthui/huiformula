import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAccountBeta, isBetaUser } from "@/lib/beta";
import type { Db } from "@/lib/db/client";
import { user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const saved = process.env.HUI_BETA_EMAILS;
afterEach(() => {
  if (saved === undefined) delete process.env.HUI_BETA_EMAILS;
  else process.env.HUI_BETA_EMAILS = saved;
});

describe("isBetaUser", () => {
  it("matches trimmed, case-insensitive emails against the list", () => {
    process.env.HUI_BETA_EMAILS = "a@x.com, b@y.com";
    expect(isBetaUser(" A@x.com ")).toBe(true);
    expect(isBetaUser("b@y.com")).toBe(true);
  });
  it("empty email is false", () => {
    process.env.HUI_BETA_EMAILS = "a@x.com";
    expect(isBetaUser("  ")).toBe(false);
  });
  it("unset env is false", () => {
    delete process.env.HUI_BETA_EMAILS;
    expect(isBetaUser("a@x.com")).toBe(false);
  });
  it("partial match is false", () => {
    process.env.HUI_BETA_EMAILS = "a@x.com";
    expect(isBetaUser("a@x.co")).toBe(false);
  });
});

describe("isAccountBeta", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
    await db.insert(user).values([
      { id: "u1", name: "One", email: "One@X.com", emailVerified: true },
      { id: "u2", name: "Two", email: "two@x.com", emailVerified: true },
      { id: "u3", name: "Three", email: "unv@x.com", emailVerified: false },
    ]);
    process.env.HUI_BETA_EMAILS = "one@x.com, unv@x.com";
  });
  it("true for a listed account, false for others and unknown ids", async () => {
    expect(await isAccountBeta(db, "u1")).toBe(true);
    expect(await isAccountBeta(db, "u2")).toBe(false);
    expect(await isAccountBeta(db, "missing")).toBe(false);
  });
  it("false when the beta email is unverified", async () => {
    expect(await isAccountBeta(db, "u3")).toBe(false);
  });
});
