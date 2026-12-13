/**
 * Operator script: move a site (and its Search Console connection) to another account.
 *
 *   DATABASE_URL=... pnpm move-site --site-id <uuid> --to-account <email> [--dry-run]
 *
 * The target account is matched by email (trimmed, case-insensitive). Updates sites.account_id and
 * gsc_connections.account_id in one transaction. Refuses an unknown site or account (exit 1); moving to the
 * current owner is a no-op. --dry-run prints what would change without writing.
 */
import { getDb } from "@/lib/db/client";
import { moveSite, planMoveSite } from "@/lib/dashboard/move-site";
import { parseMoveSiteArgs } from "@/lib/dashboard/move-site-args";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  const parsed = parseMoveSiteArgs(process.argv.slice(2));
  if (!parsed.ok) fail(parsed.error);
  const { siteId, toAccount, dryRun } = parsed.args;

  const db = getDb();
  const plan = await planMoveSite(db, siteId, toAccount);
  console.log(`site:         ${plan.siteId} ${plan.domain}`);
  console.log(`from account: ${plan.from}`);
  console.log(`to account:   ${plan.to}`);
  if (plan.fromId === plan.toId) {
    console.log("Already owned by that account; nothing to do.");
    process.exit(0);
  }
  if (dryRun) {
    console.log("Dry run: no changes written.");
    process.exit(0);
  }
  const result = await moveSite(db, siteId, toAccount);
  console.log(result.moved ? "Moved (site and Search Console connection)." : "Already owned by that account; nothing to do.");
  process.exit(0);
}

main().catch((err: unknown) => fail(`move-site failed: ${err instanceof Error ? err.message : "unknown error"}`));
