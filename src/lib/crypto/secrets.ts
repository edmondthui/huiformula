import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ENV = "HUI_MASTER_KEY";
const MASK_PREFIX = "••••";
const MASK_MIN_LENGTH = 8;

const DECRYPT_ERROR = "Failed to decrypt secret";

function loadMasterKey(): Buffer {
  const encoded = process.env[KEY_ENV];
  if (!encoded) {
    throw new Error(`${KEY_ENV} is not set`);
  }
  const key = Buffer.from(encoded, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(`${KEY_ENV} must be a base64-encoded ${KEY_BYTES}-byte key`);
  }
  return key;
}

function resolveKey(key?: Buffer): Buffer {
  if (key === undefined) return loadMasterKey();
  if (key.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  }
  return key;
}

/** Encrypts a secret with AES-256-GCM. Output: `v1.<iv b64>.<tag b64>.<ciphertext b64>`. */
export function encryptSecret(plain: string, key?: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, resolveKey(key), iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(
    ".",
  );
}

/**
 * Decrypts a blob produced by `encryptSecret`. Any failure (malformed blob,
 * wrong key, tampering) throws a generic error that never includes the
 * ciphertext or plaintext.
 */
export function decryptSecret(blob: string, key?: Buffer): string {
  const resolved = resolveKey(key);
  const parts = blob.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error(DECRYPT_ERROR);
  }
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const ciphertext = Buffer.from(parts[3], "base64");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new Error(DECRYPT_ERROR);
    }
    const decipher = createDecipheriv(ALGORITHM, resolved, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(DECRYPT_ERROR);
  }
}

/** Shows only the last 4 characters of a secret, e.g. `••••1234`. */
export function maskSecret(plain: string): string {
  if (plain.length < MASK_MIN_LENGTH) return MASK_PREFIX;
  return MASK_PREFIX + plain.slice(-4);
}
