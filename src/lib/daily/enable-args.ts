import { parseArgs } from "node:util";

export const ENABLE_DAILY_USAGE =
  "Usage: enable-daily <domain> (--account <email> | --site-id <uuid>) [--all] [--hour 0-23] [--tz <IANA timezone>]";

export type EnableDailyArgs = {
  domain: string;
  account: string | null;
  siteId: string | null;
  all: boolean;
  hour: number | null;
  tz: string | null;
};

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Pure parse + validation of the enable-daily command line. Returns an error message instead of exiting. */
export function parseEnableDailyArgs(argv: string[]): { ok: true; args: EnableDailyArgs } | { ok: false; error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { hour: { type: "string" }, tz: { type: "string" }, account: { type: "string" }, "site-id": { type: "string" }, all: { type: "boolean" } },
    });
  } catch (err) {
    return { ok: false, error: `${err instanceof Error ? err.message : "Invalid arguments"}\n${ENABLE_DAILY_USAGE}` };
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) return { ok: false, error: ENABLE_DAILY_USAGE };
  const domain = positionals[0]!.trim().toLowerCase();
  if (!domain) return { ok: false, error: ENABLE_DAILY_USAGE };

  const account = typeof values.account === "string" ? values.account.trim().toLowerCase() : null;
  const siteId = typeof values["site-id"] === "string" ? values["site-id"].trim().toLowerCase() : null;
  if (!account && !siteId) return { ok: false, error: `Refusing to guess whose site this is: pass --account <email> or --site-id <uuid>.\n${ENABLE_DAILY_USAGE}` };
  if (account && siteId) return { ok: false, error: "Pass --account or --site-id, not both." };
  if (siteId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(siteId)) return { ok: false, error: `Invalid --site-id "${siteId}": expected a UUID.` };
  if (account && !/^[^\s@]+@[^\s@]+$/.test(account)) return { ok: false, error: `Invalid --account "${account}": expected an email address.` };

  let hour: number | null = null;
  if (typeof values.hour === "string") {
    if (!/^\d{1,2}$/.test(values.hour) || Number(values.hour) > 23) return { ok: false, error: `Invalid --hour "${values.hour}": expected an integer from 0 to 23.` };
    hour = Number(values.hour);
  }
  let tz: string | null = null;
  if (typeof values.tz === "string") {
    if (!validTimeZone(values.tz)) return { ok: false, error: `Invalid --tz "${values.tz}": expected an IANA timezone such as America/New_York.` };
    tz = values.tz;
  }
  return { ok: true, args: { domain, account, siteId, all: values.all === true, hour, tz } };
}

/** Decides whether the matched rows may be updated. More than one match needs an explicit --all. */
export function checkMatchCount(count: number, all: boolean): { ok: true } | { ok: false; error: string } {
  if (count === 0) return { ok: false, error: "No matching site. This script never creates sites." };
  if (count > 1 && !all) return { ok: false, error: `${count} sites match; refusing to update them all. Narrow it with --site-id, or pass --all to update every match.` };
  return { ok: true };
}
