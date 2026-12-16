import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentKeyId,
  decryptAndUpgrade,
  decryptSecret,
  deriveSubkey,
  encryptSecret,
  maskSecret,
  needsReencrypt,
  openWithKey,
  SECRET_CONTEXT,
  sealWithKey,
} from "@/lib/crypto/secrets";

/** Written by the original (pre-v2) encryptSecret with HUI_MASTER_KEY = 32 bytes of 0x09. */
const LEGACY_KEY = Buffer.alloc(32, 9).toString("base64");
const LEGACY_BLOB = "v1.MiCwECH/3685IMaU.sok3lH0Sia7RSmcGNN75wA==.qrcFo5z/r6gE2qxosl0V4j5EcXZnN6A=";
const LEGACY_PLAIN = "legacy-wp-password 1234";

const ctx = SECRET_CONTEXT.wpPassword("site-1");

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_MASTER_KEY_CURRENT_KID", "");
  vi.stubEnv("HUI_MASTER_KEYS", "");
  vi.stubEnv("HUI_MASTER_KEY_K1", "");
  vi.stubEnv("HUI_MASTER_KEY_K2", "");
});

describe("v1 (legacy)", () => {
  it("decrypts a ciphertext written by the original code, with or without a context", () => {
    vi.stubEnv("HUI_MASTER_KEY", LEGACY_KEY);
    expect(decryptSecret(LEGACY_BLOB)).toBe(LEGACY_PLAIN);
    expect(decryptSecret(LEGACY_BLOB, ctx)).toBe(LEGACY_PLAIN);
  });

  it("is still written when no context is given", () => {
    const blob = encryptSecret("sk-ant-default-key");
    expect(blob.startsWith("v1.")).toBe(true);
    expect(decryptSecret(blob)).toBe("sk-ant-default-key");
  });

  it("tampered ciphertext throws a generic error without the plaintext", () => {
    const [version, iv, tag, ciphertext] = encryptSecret("sk-secret-XYZ").split(".");
    const flipped = Buffer.from(ciphertext, "base64");
    flipped[0] ^= 0xff;
    const tampered = [version, iv, tag, flipped.toString("base64")].join(".");
    expect(() => decryptSecret(tampered)).toThrow("Failed to decrypt secret");
    try {
      decryptSecret(tampered);
    } catch (err) {
      expect(String(err)).not.toContain("sk-secret-XYZ");
    }
  });
});

describe("v2", () => {
  it("round-trips with the same context and uses v2:<kid>:<iv>:<ct>:<tag>", () => {
    const blob = encryptSecret("sk-ant-abcdef1234", ctx);
    const parts = blob.split(":");
    expect(parts).toHaveLength(5);
    expect(parts.slice(0, 2)).toEqual(["v2", "k1"]);
    expect(decryptSecret(blob, ctx)).toBe("sk-ant-abcdef1234");
  });

  it("two encryptions of the same plaintext differ", () => {
    expect(encryptSecret("same", ctx)).not.toBe(encryptSecret("same", ctx));
  });

  it("refuses another context, or no context", () => {
    const blob = encryptSecret("sk-ant-abcdef1234", ctx);
    expect(() => decryptSecret(blob, SECRET_CONTEXT.wpPassword("site-2"))).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret(blob, SECRET_CONTEXT.aiKey("site-1"))).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret(blob)).toThrow("Failed to decrypt secret");
  });

  it("refuses tampering, a wrong key and a swapped key id", () => {
    const blob = encryptSecret("sk-secret-XYZ", ctx);
    const [v, kid, iv, ct, tag] = blob.split(":");
    const flipped = Buffer.from(ct, "base64url");
    flipped[0] ^= 0xff;
    expect(() => decryptSecret([v, kid, iv, flipped.toString("base64url"), tag].join(":"), ctx)).toThrow("Failed to decrypt secret");
    vi.stubEnv("HUI_MASTER_KEY_K2", process.env.HUI_MASTER_KEY!);
    expect(() => decryptSecret([v, "k2", iv, ct, tag].join(":"), ctx)).toThrow("Failed to decrypt secret");
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    expect(() => decryptSecret(blob, ctx)).toThrow("Failed to decrypt secret");
  });

  it("rejects malformed blobs with a generic error", () => {
    expect(() => decryptSecret("not-a-blob", ctx)).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret("v2.a.b.c", ctx)).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret("v2:k1:a:b", ctx)).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret("v2:../x:a:b:c", ctx)).toThrow("Failed to decrypt secret");
  });
});

describe("key rotation", () => {
  it("encrypts under HUI_MASTER_KEY_CURRENT_KID and still reads older keys", () => {
    const old = encryptSecret("value", ctx);
    const legacy = encryptSecret("legacy");
    vi.stubEnv("HUI_MASTER_KEY_K2", randomBytes(32).toString("base64"));
    vi.stubEnv("HUI_MASTER_KEY_CURRENT_KID", "k2");
    expect(currentKeyId()).toBe("k2");
    const fresh = encryptSecret("value", ctx);
    expect(fresh.split(":")[1]).toBe("k2");
    expect(decryptSecret(fresh, ctx)).toBe("value");
    expect(decryptSecret(old, ctx)).toBe("value");
    expect(decryptSecret(legacy)).toBe("legacy");
    expect(needsReencrypt(old)).toBe(true);
    expect(needsReencrypt(legacy)).toBe(true);
    expect(needsReencrypt(fresh)).toBe(false);
  });

  it("reads keys from the HUI_MASTER_KEYS ring", () => {
    vi.stubEnv("HUI_MASTER_KEYS", `k3:${randomBytes(32).toString("base64")}, k4:${randomBytes(32).toString("base64")}`);
    vi.stubEnv("HUI_MASTER_KEY_CURRENT_KID", "k4");
    const blob = encryptSecret("ring", ctx);
    expect(blob.split(":")[1]).toBe("k4");
    expect(decryptSecret(blob, ctx)).toBe("ring");
  });

  it("names the missing env var (never a value)", () => {
    vi.stubEnv("HUI_MASTER_KEY_CURRENT_KID", "k9");
    expect(() => encryptSecret("x", ctx)).toThrow(/HUI_MASTER_KEY_K9/);
  });

  it("decryptAndUpgrade returns a v2 blob under the current key for legacy and old-key values", () => {
    const legacy = encryptSecret("pw");
    const { plain, upgraded } = decryptAndUpgrade(legacy, ctx);
    expect(plain).toBe("pw");
    expect(upgraded?.startsWith("v2:k1:")).toBe(true);
    expect(decryptSecret(upgraded!, ctx)).toBe("pw");
    expect(decryptAndUpgrade(upgraded!, ctx).upgraded).toBeNull();
  });
});

describe("HUI_MASTER_KEY validation", () => {
  it("throws naming the env var when missing", () => {
    vi.stubEnv("HUI_MASTER_KEY", "");
    expect(() => encryptSecret("x")).toThrow(/HUI_MASTER_KEY/);
    expect(() => encryptSecret("x", ctx)).toThrow(/HUI_MASTER_KEY/);
  });

  it("throws naming the env var when the key is not 32 bytes", () => {
    vi.stubEnv("HUI_MASTER_KEY", Buffer.alloc(16).toString("base64"));
    expect(() => encryptSecret("x", ctx)).toThrow(/HUI_MASTER_KEY/);
  });
});

describe("derived subkeys", () => {
  it("are stable per purpose, differ between purposes and from the master key", () => {
    const a = deriveSubkey("hui/wp-state");
    expect(a).toHaveLength(32);
    expect(deriveSubkey("hui/wp-state").equals(a)).toBe(true);
    expect(deriveSubkey("hui/other").equals(a)).toBe(false);
    expect(a.equals(Buffer.from(process.env.HUI_MASTER_KEY!, "base64"))).toBe(false);
  });

  it("sealWithKey round-trips and binds the AAD", () => {
    const key = deriveSubkey("hui/wp-state");
    const blob = sealWithKey("{}", key, "aad");
    expect(openWithKey(blob, key, "aad")).toBe("{}");
    expect(() => openWithKey(blob, key, "other")).toThrow("Failed to decrypt secret");
    expect(() => openWithKey(blob, randomBytes(32), "aad")).toThrow("Failed to decrypt secret");
  });
});

describe("maskSecret", () => {
  it("keeps only the last 4 characters", () => {
    expect(maskSecret("sk-ant-abcdef1234")).toBe("••••1234");
  });
  it("hides values shorter than 8 characters", () => {
    expect(maskSecret("short")).toBe("••••");
  });
});

describe("shopify contexts", () => {
  it("an access-token blob does not open with the refresh-token context", () => {
    const blob = encryptSecret("shpat_x", SECRET_CONTEXT.shopifyAccessToken("hui-dev-test.myshopify.com"));
    expect(decryptSecret(blob, SECRET_CONTEXT.shopifyAccessToken("hui-dev-test.myshopify.com"))).toBe("shpat_x");
    expect(() => decryptSecret(blob, SECRET_CONTEXT.shopifyRefreshToken("hui-dev-test.myshopify.com"))).toThrow("Failed to decrypt secret");
  });

  it("a WordPress-context blob does not open with a Shopify context", () => {
    const blob = encryptSecret("pw", SECRET_CONTEXT.wpPassword("site-1"));
    expect(() => decryptSecret(blob, SECRET_CONTEXT.shopifyAccessToken("hui-dev-test.myshopify.com"))).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret(blob, SECRET_CONTEXT.storefrontPassword("site-1"))).toThrow("Failed to decrypt secret");
  });

  it("context strings are exact", () => {
    expect(SECRET_CONTEXT.shopifyAccessToken("s.myshopify.com")).toBe("shopify_installations:access_enc:s.myshopify.com");
    expect(SECRET_CONTEXT.shopifyRefreshToken("s.myshopify.com")).toBe("shopify_installations:refresh_enc:s.myshopify.com");
    expect(SECRET_CONTEXT.storefrontPassword("site-1")).toBe("site_settings:storefront_password_enc:site-1");
  });
});

describe("sealCookie / openCookie", () => {
  const isP = (v: unknown): v is { a: string } => typeof (v as { a?: unknown })?.a === "string";

  it("round-trips a payload with an expiry and refuses it afterwards", async () => {
    const { sealCookie, openCookie } = await import("@/lib/crypto/secrets");
    const c = sealCookie("hui/test", "cookie_a", { a: "x" }, 60, 1_000);
    expect(openCookie("hui/test", "cookie_a", c, isP, 2_000)).toEqual({ a: "x", exp: 61_000 });
    expect(openCookie("hui/test", "cookie_a", c, isP, 61_000)).toBeNull();
  });

  it("does not open under another purpose, another cookie name, a bad shape or garbage", async () => {
    const { sealCookie, openCookie } = await import("@/lib/crypto/secrets");
    const c = sealCookie("hui/test", "cookie_a", { a: "x" }, 60, 1_000);
    expect(openCookie("hui/other", "cookie_a", c, isP, 2_000)).toBeNull();
    expect(openCookie("hui/test", "cookie_b", c, isP, 2_000)).toBeNull();
    expect(openCookie("hui/test", "cookie_a", c, (v): v is { a: string } => false, 2_000)).toBeNull();
    expect(openCookie("hui/test", "cookie_a", "garbage", isP, 2_000)).toBeNull();
    expect(openCookie("hui/test", "cookie_a", undefined, isP, 2_000)).toBeNull();
  });

  it("is the sealed blob itself, cookie-safe, with no second base64 layer", async () => {
    const { sealCookie } = await import("@/lib/crypto/secrets");
    const c = sealCookie("hui/test", "cookie_a", { a: "x" }, 60, 1_000);
    expect(c).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });
});
