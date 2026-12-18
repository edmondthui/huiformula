import { EventEmitter } from "node:events";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepAwakeForDatabase } from "@/lib/db/keep-awake";

/** What @vercel/functions reads the current request from. */
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");
const globals = globalThis as unknown as Record<symbol, unknown>;

type ConnectCallback = (err?: Error) => void;
let connecting: ConnectCallback[] = [];

/** A pg client whose handshake ends only when the test says so. */
class FakeClient extends EventEmitter {
  _queryable = true;
  _ending = false;
  connect(cb: ConnectCallback) {
    connecting.push(cb);
  }
  query(_text: unknown, _values: unknown, cb: (err: Error | null, res?: unknown) => void) {
    setImmediate(() => cb(null, { rows: [] }));
  }
  end(cb?: () => void) {
    cb?.();
  }
  ref() {}
  unref() {}
}

/** Promises the function must stay awake for, with whether each has settled. */
let held: { settled: boolean }[] = [];
const awake = () => held.some((h) => !h.settled);
const tick = () => new Promise((r) => setImmediate(() => setImmediate(r)));

function newPool(idleTimeoutMillis = 20) {
  const pool = new Pool({ Client: FakeClient as never, idleTimeoutMillis });
  pool.on("error", () => {});
  keepAwakeForDatabase(pool);
  return pool;
}

describe("keepAwakeForDatabase", () => {
  beforeEach(() => {
    connecting = [];
    held = [];
    vi.stubEnv("VERCEL_URL", "hui.example");
    vi.stubEnv("VERCEL_REGION", "iad1");
    globals[REQUEST_CONTEXT] = {
      get: () => ({
        waitUntil: (p: Promise<unknown>) => {
          const h = { settled: false };
          held.push(h);
          p.finally(() => (h.settled = true));
        },
      }),
    };
  });
  afterEach(() => {
    delete globals[REQUEST_CONTEXT];
    vi.unstubAllEnvs();
  });

  it("stays awake while a connection is still opening", async () => {
    const query = newPool().query("select 1");
    await tick();
    expect(connecting).toHaveLength(1);
    expect(awake()).toBe(true);
    connecting[0]();
    await query;
  });

  it("stays awake while a connection is checked out, and through its idle time after that", async () => {
    const pool = newPool();
    const checkout = pool.connect();
    await tick();
    connecting[0]();
    const client = await checkout;
    await tick();
    expect(awake()).toBe(true);
    client.release();
    await tick();
    expect(awake()).toBe(true);
    await vi.waitFor(() => expect(awake()).toBe(false), 2000);
    expect(pool.totalCount).toBe(0);
  });

  it("lets go when the connection fails, and the caller still gets the error", async () => {
    const query = newPool().query("select 1");
    await tick();
    connecting[0](new Error("Authentication timed out"));
    await expect(query).rejects.toThrow("Authentication timed out");
    await tick();
    expect(awake()).toBe(false);
  });

  it("works with no request, as in the worker", async () => {
    delete globals[REQUEST_CONTEXT];
    vi.unstubAllEnvs();
    const query = newPool().query("select 1");
    await tick();
    connecting[0]();
    await expect(query).resolves.toMatchObject({ rows: [] });
    expect(held).toHaveLength(0);
  });
});
