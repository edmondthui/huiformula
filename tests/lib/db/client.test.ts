import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const pools: EventEmitter[] = [];
vi.mock("pg", () => ({
  Pool: class extends EventEmitter {
    options = { idleTimeoutMillis: 10_000 };
    connect() {}
    constructor(readonly opts: unknown) {
      super();
      pools.push(this);
    }
  },
}));

describe("db client", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("importing never needs DATABASE_URL; first use without it throws a clear error", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const { db } = await import("@/lib/db/client");
    expect(() => db.select).toThrow("DATABASE_URL is not set");
  });

  it("logs pool errors without the connection string and does not crash", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://user:s3cret@db.example/hui");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { getDb } = await import("@/lib/db/client");
    getDb();
    const pool = pools.at(-1)!;
    expect(pool.listenerCount("error")).toBe(1);
    pool.emit("error", new Error("Connection terminated unexpectedly"));
    expect(log).toHaveBeenCalledWith("Postgres pool error: Connection terminated unexpectedly");
    expect(JSON.stringify(log.mock.calls)).not.toContain("s3cret");
  });
});
