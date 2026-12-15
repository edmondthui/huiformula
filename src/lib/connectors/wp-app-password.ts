/**
 * One-click connect delivers the Application Password in the callback's query string, where it
 * can land in access logs. After a successful connect HUI uses it exactly once: to create a fresh
 * Application Password (sent back in a response body, never a URL), check the fresh one works,
 * then delete the delivered one. Any failure keeps the delivered password and connect goes on.
 */
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { WP_APP_ID, WP_APP_NAME } from "./wp-authorize";
import { wpClient, WpError } from "./wp-client";

const ROUTE = "/wp/v2/users/me/application-passwords";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RotateResult =
  | { rotated: true; password: string; /** False when the delivered password could not be deleted. */ deliveredRevoked: boolean }
  | { rotated: false; password: string; stage: string };

/** A log line that carries the stage and WordPress's status/code only: never a password or token. */
function warn(stage: string, err?: unknown): void {
  const detail = err instanceof WpError ? ` (HTTP ${err.status}${err.code ? ` ${err.code}` : ""})` : "";
  console.warn(`wordpress connect: Application Password rotation: ${stage}${detail}`);
}

const uuidOf = (v: unknown): string | null => {
  const uuid = v && typeof v === "object" ? (v as { uuid?: unknown }).uuid : undefined;
  return typeof uuid === "string" && UUID_RE.test(uuid) ? uuid : null;
};

export async function rotateDeliveredPassword(
  wpUrl: string,
  wpUser: string,
  delivered: string,
  fetch: FetchLike = safeFetch,
): Promise<RotateResult> {
  const keep = (stage: string, err?: unknown): RotateResult => {
    warn(`${stage}; keeping the delivered password`, err);
    return { rotated: false, password: delivered, stage };
  };
  const old = wpClient({ wpUrl, wpUser, password: delivered }, fetch);

  // Which password was delivered: needed to delete it, so without it nothing is created.
  let deliveredUuid: string | null;
  try {
    deliveredUuid = uuidOf(await old.get(`${ROUTE}/introspect`));
  } catch (err) {
    return keep("introspect failed", err);
  }
  if (!deliveredUuid) return keep("introspect gave no uuid");

  let created: { uuid: string; password: string };
  try {
    const res = await old.post<{ uuid?: unknown; password?: unknown }>(ROUTE, { name: WP_APP_NAME, app_id: WP_APP_ID });
    const uuid = uuidOf(res);
    if (!uuid || typeof res.password !== "string" || res.password.trim() === "" || uuid === deliveredUuid) {
      return keep("create returned no usable password");
    }
    created = { uuid, password: res.password.trim() };
  } catch (err) {
    return keep("create failed", err);
  }

  const fresh = wpClient({ wpUrl, wpUser, password: created.password }, fetch);
  try {
    if (uuidOf(await fresh.get(`${ROUTE}/introspect`)) !== created.uuid) throw new Error("uuid mismatch");
  } catch (err) {
    // The new one doesn't work: take it back out (best effort) and keep the delivered one.
    await old.del(`${ROUTE}/${created.uuid}`).catch(() => undefined);
    return keep("new password failed its check", err);
  }

  let deliveredRevoked = false;
  let delErr: unknown;
  try {
    const res = await fresh.del<{ deleted?: unknown }>(`${ROUTE}/${deliveredUuid}`);
    deliveredRevoked = res?.deleted === true;
  } catch (err) {
    delErr = err;
  }
  if (!deliveredRevoked) warn("delivered password not deleted; using the new one", delErr);
  return { rotated: true, password: created.password, deliveredRevoked };
}
