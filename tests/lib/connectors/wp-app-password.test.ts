import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorForSite } from "@/lib/connectors/registry";
import { rotateDeliveredPassword } from "@/lib/connectors/wp-app-password";
import { WP_APP_ID } from "@/lib/connectors/wp-authorize";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { connections, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";
import { APP_PASSWORD_UUID, fakeWordPress } from "../../helpers/fake-wp";

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const noPasswordLogged = (password: string) => {
  for (const args of warn.mock.calls) expect(args.map(String).join(" ")).not.toContain(password);
};

describe("rotateDeliveredPassword", () => {
  it("creates a fresh HUI password, checks it, and deletes the delivered one", async () => {
    const wp = fakeWordPress();
    const res = await rotateDeliveredPassword(wp.origin, wp.user, wp.password, wp.fetch);
    expect(res.rotated).toBe(true);
    expect(res).toMatchObject({ deliveredRevoked: true });
    expect(res.password).not.toBe(wp.password);
    expect(wp.state.appPasswordRevoked).toBe(true);
    const live = [...wp.state.appPasswords.values()];
    expect(live).toEqual([{ password: res.password, name: "HUI", app_id: WP_APP_ID }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the delivered password when WordPress won't create one", async () => {
    const wp = fakeWordPress();
    wp.state.allowCreate = false;
    const res = await rotateDeliveredPassword(wp.origin, wp.user, wp.password, wp.fetch);
    expect(res).toEqual({ rotated: false, password: wp.password, stage: "create failed" });
    expect(wp.state.appPasswords.has(APP_PASSWORD_UUID)).toBe(true);
    expect(warn).toHaveBeenCalled();
    noPasswordLogged(wp.password);
  });

  it("keeps the delivered password when introspect isn't available (nothing is created)", async () => {
    const wp = fakeWordPress();
    wp.setIntercept((c) => (c.path.endsWith("/introspect") ? wp.wpError(404, "rest_no_route", "No route.") : undefined));
    const res = await rotateDeliveredPassword(wp.origin, wp.user, wp.password, wp.fetch);
    expect(res.rotated).toBe(false);
    expect(res.password).toBe(wp.password);
    expect(wp.state.appPasswords.size).toBe(1);
  });

  it("removes the new password and keeps the delivered one when the new one doesn't work", async () => {
    const wp = fakeWordPress();
    let introspects = 0;
    wp.setIntercept((c) => (c.path.endsWith("/introspect") && ++introspects === 2 ? wp.wpError(401, "incorrect_password", "Nope.") : undefined));
    const res = await rotateDeliveredPassword(wp.origin, wp.user, wp.password, wp.fetch);
    expect(res).toMatchObject({ rotated: false, password: wp.password });
    expect([...wp.state.appPasswords.keys()]).toEqual([APP_PASSWORD_UUID]);
    noPasswordLogged(wp.password);
  });

  it("uses the new password even when the delivered one can't be deleted, and warns", async () => {
    const wp = fakeWordPress();
    wp.setIntercept((c) => (c.method === "DELETE" ? wp.wpError(500, "oops", "Down.") : undefined));
    const res = await rotateDeliveredPassword(wp.origin, wp.user, wp.password, wp.fetch);
    expect(res).toMatchObject({ rotated: true, deliveredRevoked: false });
    expect(res.password).not.toBe(wp.password);
    expect(warn).toHaveBeenCalled();
    noPasswordLogged(wp.password);
    noPasswordLogged(res.password);
  });
});

describe("stored WordPress passwords (backward compatibility)", () => {
  it("reads a legacy v1 row and re-encrypts it to v2 with the site's context", async () => {
    const db = await createTestDb();
    const wp = fakeWordPress();
    const [site] = await db.insert(sites).values({ accountId: "a", url: `${wp.origin}/`, domain: "shop.example" }).returning();
    const legacy = encryptSecret(wp.password);
    expect(legacy.startsWith("v1.")).toBe(true);
    await db.insert(connections).values({
      siteId: site.id, platform: "wordpress", status: "active", wpUrl: wp.origin, wpUser: wp.user, secretEnc: legacy, capabilities: ["meta_description"],
    });
    const connector = await connectorForSite(db, site.id, wp.fetch);
    expect(connector.platform).toBe("wordpress");
    const [row] = await db.select().from(connections).where(eq(connections.siteId, site.id));
    expect(row.status).toBe("active");
    expect(row.secretEnc.startsWith("v2:k1:")).toBe(true);
    expect(decryptSecret(row.secretEnc, SECRET_CONTEXT.wpPassword(site.id))).toBe(wp.password);
    expect(() => decryptSecret(row.secretEnc, SECRET_CONTEXT.wpPassword("another-site"))).toThrow();
  });
});
