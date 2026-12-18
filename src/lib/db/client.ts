import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { keepAwakeForDatabase } from "./keep-awake";
import * as schema from "./schema";

/**
 * Shared Postgres Drizzle type. Both the node-postgres client (prod: Neon pooled URL, local
 * Postgres) and the PGlite (tests) client satisfy it, so application code takes `db: Db`.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let instance: Db | undefined;

/** Lazily creates the node-postgres pool; throws a clear error only when used without DATABASE_URL. */
export function getDb(): Db {
  if (!instance) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    const pool = new Pool({ connectionString: url });
    // An idle client can error (e.g. the server closed the connection). Without a listener
    // that would crash the process. Log only the message, never the connection string.
    pool.on("error", (err) => {
      console.error(`Postgres pool error: ${err.message}`);
    });
    keepAwakeForDatabase(pool);
    instance = drizzle(pool, { schema });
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
