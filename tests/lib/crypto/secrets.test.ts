import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, maskSecret } from "@/lib/crypto/secrets";

const keyA = randomBytes(32);
const keyB = randomBytes(32);

describe("secrets", () => {
  it("round-trips", () => {
    const blob = encryptSecret("sk-ant-abcdef1234", keyA);
    expect(decryptSecret(blob, keyA)).toBe("sk-ant-abcdef1234");
  });

  it("two encryptions of the same plaintext differ", () => {
    const first = encryptSecret("same-value", keyA);
    const second = encryptSecret("same-value", keyA);
    expect(first).not.toBe(second);
  });

  it("tampered ciphertext throws", () => {
    const [version, iv, tag, ciphertext] = encryptSecret("sk-secret-XYZ", keyA).split(".");
    const flipped = Buffer.from(ciphertext, "base64");
    flipped[0] ^= 0xff;
    const tampered = [version, iv, tag, flipped.toString("base64")].join(".");
    expect(() => decryptSecret(tampered, keyA)).toThrow();
  });

  it("wrong key throws", () => {
    const blob = encryptSecret("sk-ant-abcdef1234", keyA);
    expect(() => decryptSecret(blob, keyB)).toThrow();
  });

  it("error message never contains the plaintext", () => {
    const [version, iv, tag, ciphertext] = encryptSecret("sk-secret-XYZ", keyA).split(".");
    const flipped = Buffer.from(ciphertext, "base64");
    flipped[0] ^= 0xff;
    const tampered = [version, iv, tag, flipped.toString("base64")].join(".");
    let caught: unknown;
    try {
      decryptSecret(tampered, keyA);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(String(caught)).not.toContain("sk-secret-XYZ");
  });

  it("rejects malformed blobs with a generic error", () => {
    expect(() => decryptSecret("not-a-blob", keyA)).toThrow("Failed to decrypt secret");
    expect(() => decryptSecret("v2.a.b.c", keyA)).toThrow("Failed to decrypt secret");
  });

  it("maskSecret keeps only the last 4 characters", () => {
    expect(maskSecret("sk-ant-abcdef1234")).toBe("••••1234");
  });

  it("maskSecret hides values shorter than 8 characters", () => {
    expect(maskSecret("short")).toBe("••••");
  });
});

describe("default key from HUI_MASTER_KEY", () => {
  const original = process.env.HUI_MASTER_KEY;

  beforeEach(() => {
    process.env.HUI_MASTER_KEY = randomBytes(32).toString("base64");
  });

  afterEach(() => {
    if (original === undefined) delete process.env.HUI_MASTER_KEY;
    else process.env.HUI_MASTER_KEY = original;
  });

  it("round-trips without an explicit key", () => {
    const blob = encryptSecret("sk-ant-default-key");
    expect(decryptSecret(blob)).toBe("sk-ant-default-key");
  });

  it("throws naming the env var when missing, without a value", () => {
    delete process.env.HUI_MASTER_KEY;
    expect(() => encryptSecret("x")).toThrow(/HUI_MASTER_KEY/);
  });

  it("throws naming the env var when the key is not 32 bytes", () => {
    process.env.HUI_MASTER_KEY = Buffer.alloc(16).toString("base64");
    expect(() => encryptSecret("x")).toThrow(/HUI_MASTER_KEY/);
  });
});
