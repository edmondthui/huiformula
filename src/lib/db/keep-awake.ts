import { attachDatabasePool, waitUntil } from "@vercel/functions";
import type { Pool, PoolClient } from "pg";

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/**
 * Keeps a Vercel function awake while a database connection is opening, in use or idle in the pool.
 *
 * Vercel suspends an instance once its response ends, also when the visitor leaves a page early. A
 * connection caught halfway through its handshake then misses the server's deadline, and the query
 * fails on wake-up ("Authentication timed out", "Connection terminated unexpectedly").
 * attachDatabasePool covers only the idle time after a release; this covers the time before it.
 * Outside a Vercel request (worker, scripts, tests) it changes nothing.
 */
export function keepAwakeForDatabase(pool: Pool): void {
  attachDatabasePool(pool);

  const inUse = new WeakMap<PoolClient, () => void>();
  // After attachDatabasePool's own listener, so its idle wait has begun before this one ends.
  pool.on("release", (_err, client) => {
    inUse.get(client)?.();
    inUse.delete(client);
  });

  const connect = pool.connect.bind(pool) as {
    (): Promise<PoolClient>;
    (callback: ConnectCallback): void;
  };
  const connectAwake = (callback?: ConnectCallback) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waitUntil(promise);
    if (callback) {
      // pool.query() comes through here.
      return connect((err, client, done) => {
        if (err || !client) resolve();
        else inUse.set(client, resolve);
        callback(err, client, done);
      });
    }
    return connect().then(
      (client) => {
        inUse.set(client, resolve);
        return client;
      },
      (err: unknown) => {
        resolve();
        throw err;
      },
    );
  };
  pool.connect = connectAwake as Pool["connect"];
}
