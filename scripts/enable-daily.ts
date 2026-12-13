/**
 * Operator script: turn daily checks on for an existing site.
 *
 *   DATABASE_URL=... pnpm enable-daily <domain> (--account <email> | --site-id <uuid>) [--all] [--hour 5] [--tz America/New_York]
 *
 * Matches sites by domain, exactly (lowercased), scoped to one account (--account, matched case-insensitively
 * against the user's email) or one site (--site-id). Refuses when more than one site matches unless --all is
 * given. Sets daily_enabled, and timezone / daily_hour when given (otherwise the current values are kept).
 * Prints every site it updated. Never creates sites; exits non-zero on bad arguments or no/ambiguous match.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { checkMatchCount, parseEnableDailyArgs } from "@/lib/daily/enable-args";
import { sites, user } from "@/lib/db/schema";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  const parsed = parseEnableDailyArgs(process.argv.slice(2));
  if (!parsed.ok) fail(parsed.error);
  const { domain, account, siteId, all, hour, tz } = parsed.args;

  const set: Partial<typeof sites.$inferInsert> = { dailyEnabled: true };
  if (hour !== null) set.dailyHour = hour;
  if (tz !== null) set.timezone = tz;

  const db = getDb();
  const scope = siteId ? eq(sites.id, siteId) : sql`${sites.accountId} in (select ${user.id} from ${user} where lower(${user.email}) = ${account})`;
  const where = and(sql`lower(${sites.domain}) = ${domain}`, scope);

  const found = await db.select({ id: sites.id }).from(sites).where(where);
  const check = checkMatchCount(found.length, all);
  if (!check.ok) fail(`${check.error} (domain "${domain}")`);

  const updated = await db
    .update(sites)
    .set(set)
    .where(where)
    .returning({ id: sites.id, domain: sites.domain, timezone: sites.timezone, dailyHour: sites.dailyHour });
  for (const s of updated) console.log(`enabled daily checks: ${s.id} ${s.domain} tz=${s.timezone} hour=${s.dailyHour}`);
  process.exit(0);
}

main().catch((err: unknown) => fail(`enable-daily failed: ${err instanceof Error ? err.message : "unknown error"}`));
