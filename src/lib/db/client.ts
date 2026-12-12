import { neonConfig, Pool } from "@neondatabase/serverless";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/neon-serverless";
import ws from "ws";
import * as schema from "./schema";

/**
 * Shared Postgres Drizzle type. Both the Neon (WebSocket, prod) client and the
 * PGlite (tests) client satisfy it, so application code takes `db: Db`.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let instance: Db | undefined;

/** Lazily creates the Neon client; throws a clear error only when used without DATABASE_URL. */
export function getDb(): Db {
  if (!instance) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    // Node has no global WebSocket constructor in all runtimes; supply one.
    neonConfig.webSocketConstructor = ws;
    instance = drizzle(new Pool({ connectionString: url }), { schema });
  }
  return instance;
}

/** Lazy proxy so importing this module never requires DATABASE_URL. */
export const db: Db = new Proxy({} as Db, {
  get(_target, prop) {
    const real = getDb();
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? value.bind(real) : value;
  },
});
