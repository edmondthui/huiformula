import { parseArgs } from "node:util";

export const MOVE_SITE_USAGE = "Usage: move-site --site-id <uuid> --to-account <email> [--dry-run]";

export type MoveSiteArgs = { siteId: string; toAccount: string; dryRun: boolean };

/** Pure parse + validation of the move-site command line. Returns an error message instead of exiting. */
export function parseMoveSiteArgs(argv: string[]): { ok: true; args: MoveSiteArgs } | { ok: false; error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { "site-id": { type: "string" }, "to-account": { type: "string" }, "dry-run": { type: "boolean" } },
    });
  } catch (err) {
    return { ok: false, error: `${err instanceof Error ? err.message : "Invalid arguments"}\n${MOVE_SITE_USAGE}` };
  }
  const { values, positionals } = parsed;
  if (positionals.length > 0) return { ok: false, error: MOVE_SITE_USAGE };
  const siteId = typeof values["site-id"] === "string" ? values["site-id"].trim().toLowerCase() : "";
  const toAccount = typeof values["to-account"] === "string" ? values["to-account"].trim().toLowerCase() : "";
  if (!siteId || !toAccount) return { ok: false, error: MOVE_SITE_USAGE };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(siteId)) return { ok: false, error: `Invalid --site-id "${siteId}": expected a UUID.` };
  if (!/^[^\s@]+@[^\s@]+$/.test(toAccount)) return { ok: false, error: `Invalid --to-account "${toAccount}": expected an email address.` };
  return { ok: true, args: { siteId, toAccount, dryRun: values["dry-run"] === true } };
}
