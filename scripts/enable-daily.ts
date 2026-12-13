/**
 * Operator script: turn daily checks on for an existing site.
 *
 *   DATABASE_URL=... pnpm enable-daily <domain> [--hour 5] [--tz America/New_York]
 *
 * Matches sites by domain, exactly (lowercased). Sets daily_enabled, and timezone / daily_hour when
 * given (otherwise the site's current values are kept). Prints every site it updated. Never creates
 * sites; exits non-zero when no site matches or an argument is invalid.
 */
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { hour: { type: "string" }, tz: { type: "string" } },
  });
  const usage = "Usage: enable-daily <domain> [--hour 0-23] [--tz <IANA timezone>]";
  if (positionals.length !== 1) fail(usage);
  const domain = positionals[0].trim().toLowerCase();
  if (!domain) fail(usage);

  const set: Partial<typeof sites.$inferInsert> = { dailyEnabled: true };
  if (values.hour !== undefined) {
    if (!/^\d{1,2}$/.test(values.hour) || Number(values.hour) > 23) fail(`Invalid --hour "${values.hour}": expected an integer from 0 to 23.`);
    set.dailyHour = Number(values.hour);
  }
  if (values.tz !== undefined) {
    if (!validTimeZone(values.tz)) fail(`Invalid --tz "${values.tz}": expected an IANA timezone such as America/New_York.`);
    set.timezone = values.tz;
  }

  const updated = await getDb()
    .update(sites)
    .set(set)
    .where(sql`lower(${sites.domain}) = ${domain}`)
    .returning({ id: sites.id, domain: sites.domain, timezone: sites.timezone, dailyHour: sites.dailyHour });
  if (updated.length === 0) fail(`No site with domain "${domain}". This script never creates sites.`);
  for (const s of updated) console.log(`enabled daily checks: ${s.id} ${s.domain} tz=${s.timezone} hour=${s.dailyHour}`);
  process.exit(0);
}

main().catch((err: unknown) => fail(`enable-daily failed: ${err instanceof Error ? err.message : "unknown error"}`));
