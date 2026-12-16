import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Secrets at rest (BYOK keys, Search Console refresh tokens, WordPress Application Passwords).
 *
 * Formats:
 * - `v1.<iv>.<tag>.<ciphertext>` (base64): legacy. AES-256-GCM with `HUI_MASTER_KEY`, no AAD.
 *   Still read everywhere; written only by callers that pass no context.
 * - `v2:<kid>:<iv>:<ciphertext>:<tag>` (base64url): AES-256-GCM with the key named by `kid`, and
 *   the caller's context (which table, column and owner the value belongs to) bound in as AAD, so
 *   a ciphertext copied into another row or column no longer decrypts.
 *
 * Keys: `k1` is `HUI_MASTER_KEY` (or `HUI_MASTER_KEY_K1`). Other key ids come from
 * `HUI_MASTER_KEY_<KID>` (e.g. `HUI_MASTER_KEY_K2`) or the ring `HUI_MASTER_KEYS="k2:<b64>,k3:<b64>"`.
 * `HUI_MASTER_KEY_CURRENT_KID` picks the key for new encryptions (default `k1`). Every key is a
 * base64-encoded 32-byte value. Keep old keys set until nothing encrypted with them is left.
 */

const ALGORITHM = "aes-256-gcm";
const V1 = "v1";
const V2 = "v2";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ENV = "HUI_MASTER_KEY";
const RING_ENV = "HUI_MASTER_KEYS";
const CURRENT_KID_ENV = "HUI_MASTER_KEY_CURRENT_KID";
const DEFAULT_KID = "k1";
const KID_RE = /^[a-z0-9]{1,16}$/;
const MASK_PREFIX = "••••";
const MASK_MIN_LENGTH = 8;

const DECRYPT_ERROR = "Failed to decrypt secret";

/** AAD contexts for each encrypted column. Each owner id is known both before insert and at read time. */
export const SECRET_CONTEXT = {
  /** `ai_credentials.key_enc` (one row per account). */
  aiKey: (accountId: string) => `ai_credentials:key_enc:${accountId}`,
  /** `connections.secret_enc` (one row per site). */
  wpPassword: (siteId: string) => `connections:secret_enc:${siteId}`,
  /** `gsc_connections.refresh_token_enc` (one row per site). */
  gscRefreshToken: (siteId: string) => `gsc_connections:refresh_token_enc:${siteId}`,
  /** `shopify_installations.access_enc` (one row per shop). */
  shopifyAccessToken: (shopDomain: string) => `shopify_installations:access_enc:${shopDomain}`,
  /** `shopify_installations.refresh_enc` (one row per shop). */
  shopifyRefreshToken: (shopDomain: string) => `shopify_installations:refresh_enc:${shopDomain}`,
  /** `site_settings.storefront_password_enc` (one row per site). */
  storefrontPassword: (siteId: string) => `site_settings:storefront_password_enc:${siteId}`,
} as const;

function decodeKey(encoded: string, envName: string): Buffer {
  const key = Buffer.from(encoded.trim(), "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(`${envName} must be a base64-encoded ${KEY_BYTES}-byte key`);
  }
  return key;
}

function ringEntry(kid: string): string | undefined {
  const ring = process.env[RING_ENV];
  if (!ring) return undefined;
  for (const part of ring.split(",")) {
    const i = part.indexOf(":");
    if (i > 0 && part.slice(0, i).trim().toLowerCase() === kid) return part.slice(i + 1);
  }
  return undefined;
}

/** The key for `kid`, from the environment (read on every call). Throws naming the env var, never the value. */
function loadKey(kid: string): Buffer {
  if (!KID_RE.test(kid)) throw new Error(DECRYPT_ERROR);
  const own = `${KEY_ENV}_${kid.toUpperCase()}`;
  if (process.env[own]) return decodeKey(process.env[own]!, own);
  if (kid === DEFAULT_KID) {
    const legacy = process.env[KEY_ENV];
    if (!legacy) throw new Error(`${KEY_ENV} is not set`);
    return decodeKey(legacy, KEY_ENV);
  }
  const fromRing = ringEntry(kid);
  if (fromRing) return decodeKey(fromRing, `${RING_ENV} (${kid})`);
  throw new Error(`${own} is not set`);
}

/** The key id new encryptions use. */
export function currentKeyId(): string {
  const kid = (process.env[CURRENT_KID_ENV] ?? "").trim().toLowerCase() || DEFAULT_KID;
  if (!KID_RE.test(kid)) throw new Error(`${CURRENT_KID_ENV} must be 1-16 lowercase letters or digits`);
  return kid;
}

const v2Aad = (kid: string, context: string) => Buffer.from(`${V2}|${kid}|${context}`, "utf8");

function seal(key: Buffer, plain: string, aad?: Buffer): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  if (aad) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return { iv, ciphertext, tag: cipher.getAuthTag() };
}

/** Throws only the generic error, whatever went wrong. */
function open(key: Buffer, iv: Buffer, ciphertext: Buffer, tag: Buffer, aad?: Buffer): string {
  try {
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error(DECRYPT_ERROR);
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(DECRYPT_ERROR);
  }
}

/**
 * Encrypts a secret. With a `context` (see `SECRET_CONTEXT`): the v2 format under the current
 * key, the context bound as AAD; decrypt with the same context. Without one: the legacy v1 format
 * (kept only for callers not yet moved to a context).
 */
export function encryptSecret(plain: string, context?: string): string {
  if (context === undefined) {
    const { iv, ciphertext, tag } = seal(loadKey(DEFAULT_KID), plain);
    return [V1, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(".");
  }
  const kid = currentKeyId();
  const { iv, ciphertext, tag } = seal(loadKey(kid), plain, v2Aad(kid, context));
  return [V2, kid, iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(":");
}

/**
 * Decrypts a v1 or v2 blob. v1 ignores `context` (it has none); v2 needs the context it was
 * written with. Any crypto failure (malformed blob, wrong key, wrong context, tampering) throws a
 * generic error that never includes the ciphertext or plaintext. A missing key throws naming the
 * env var.
 */
export function decryptSecret(blob: string, context?: string): string {
  if (blob.startsWith(`${V2}:`)) {
    const parts = blob.split(":");
    if (parts.length !== 5 || context === undefined) throw new Error(DECRYPT_ERROR);
    const [, kid, iv, ciphertext, tag] = parts;
    const key = loadKey(kid);
    return open(key, Buffer.from(iv, "base64url"), Buffer.from(ciphertext, "base64url"), Buffer.from(tag, "base64url"), v2Aad(kid, context));
  }
  const parts = blob.split(".");
  if (parts.length !== 4 || parts[0] !== V1) throw new Error(DECRYPT_ERROR);
  const key = loadKey(DEFAULT_KID);
  return open(key, Buffer.from(parts[1], "base64"), Buffer.from(parts[3], "base64"), Buffer.from(parts[2], "base64"));
}

/** True when a blob should be rewritten: legacy v1, or v2 under a key other than the current one. */
export function needsReencrypt(blob: string): boolean {
  if (!blob.startsWith(`${V2}:`)) return blob.startsWith(`${V1}.`);
  return blob.split(":")[1] !== currentKeyId();
}

/**
 * Decrypts, and when the blob is legacy or under an old key also returns it re-encrypted (v2,
 * current key, same context) for the caller to store. `upgraded` is null when nothing changed or
 * re-encryption failed (reading never fails because of it).
 */
export function decryptAndUpgrade(blob: string, context: string): { plain: string; upgraded: string | null } {
  const plain = decryptSecret(blob, context);
  let upgraded: string | null = null;
  try {
    if (needsReencrypt(blob)) upgraded = encryptSecret(plain, context);
  } catch {
    upgraded = null;
  }
  return { plain, upgraded };
}

/**
 * A 32-byte subkey of the current master key for one purpose (HKDF-SHA256, `info` names the
 * purpose), so values that aren't stored secrets (e.g. short-lived state cookies) never use the
 * master key itself.
 */
export function deriveSubkey(info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", loadKey(currentKeyId()), Buffer.alloc(0), Buffer.from(info, "utf8"), KEY_BYTES));
}

/** AES-256-GCM with an explicit key and AAD: `<iv>.<ciphertext>.<tag>` (base64url). For derived-key uses only. */
export function sealWithKey(plain: string, key: Buffer, aad: string): string {
  if (key.length !== KEY_BYTES) throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  const { iv, ciphertext, tag } = seal(key, plain, Buffer.from(aad, "utf8"));
  return [iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(".");
}

/** Opens a `sealWithKey` blob; throws the generic error on any failure. */
export function openWithKey(blob: string, key: Buffer, aad: string): string {
  const parts = blob.split(".");
  if (parts.length !== 3 || key.length !== KEY_BYTES) throw new Error(DECRYPT_ERROR);
  return open(key, Buffer.from(parts[0], "base64url"), Buffer.from(parts[1], "base64url"), Buffer.from(parts[2], "base64url"), Buffer.from(aad, "utf8"));
}

/**
 * A short-lived signed-and-encrypted cookie value: `payload` plus an `exp` (ms), sealed with a
 * subkey for `info` and the cookie name as AAD, then base64url so it is cookie-safe. Another
 * purpose or cookie name never opens it.
 */
export function sealCookie(info: string, aad: string, payload: object, ttlSeconds: number, now = Date.now()): string {
  const sealed = sealWithKey(JSON.stringify({ ...payload, exp: now + ttlSeconds * 1000 }), deriveSubkey(info), aad);
  return Buffer.from(sealed).toString("base64url");
}

/** The payload when the cookie opens, passes `isShape` and is unexpired; otherwise null. */
export function openCookie<T extends { exp: number }>(
  info: string,
  aad: string,
  cookie: string | undefined,
  isShape: (v: unknown) => v is Omit<T, "exp">,
  now = Date.now(),
): T | null {
  if (!cookie) return null;
  try {
    const sealed = Buffer.from(cookie, "base64url").toString("utf8");
    const v = JSON.parse(openWithKey(sealed, deriveSubkey(info), aad)) as unknown;
    if (!isShape(v)) return null;
    const exp = (v as unknown as { exp?: unknown }).exp;
    return typeof exp === "number" && exp > now ? (v as unknown as T) : null;
  } catch {
    return null;
  }
}

/** Shows only the last 4 characters of a secret, e.g. `••••1234`. */
export function maskSecret(plain: string): string {
  if (plain.length < MASK_MIN_LENGTH) return MASK_PREFIX;
  return MASK_PREFIX + plain.slice(-4);
}
