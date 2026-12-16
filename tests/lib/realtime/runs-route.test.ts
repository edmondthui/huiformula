import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PAUSED_RUN_MESSAGE } from "@/lib/daily/run-display";
import type { Db } from "@/lib/db/client";
import { runs, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const state: { db: Db; user: { id: string } | null } = { db: undefined as never, user: null };
const createPublicToken = vi.fn();

vi.mock("@/lib/db/client", () => ({ db: new Proxy({}, { get: (_t, k) => Reflect.get(state.db, k) }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@trigger.dev/sdk", () => ({ auth: { createPublicToken: (...a: unknown[]) => createPublicToken(...a) } }));

import { GET } from "@/app/api/runs/[runId]/route";

async function seed(triggerRunId: string | null, status: "queued" | "running" | "succeeded" = "running") {
  const [site] = await state.db.insert(sites).values({ accountId: "owner", url: "https://example.com", domain: "example.com" }).returning();
  const [run] = await state.db
    .insert(runs)
    .values({ siteId: site!.id, type: "audit", mode: "free", tokenBudget: 1000, status, triggerRunId })
    .returning();
  return run!.id;
}

const call = (runId: string, query = "") => GET(new Request(`http://x/api/runs/${runId}${query}`), { params: Promise.resolve({ runId }) } as never);

beforeEach(async () => {
  state.db = await createTestDb();
  state.user = { id: "owner" };
  createPublicToken.mockReset();
  createPublicToken.mockResolvedValue("tok");
});

describe("GET /api/runs/[runId] realtime", () => {
  it("owner with a Trigger run id gets a scoped token", async () => {
    const id = await seed("run_1");
    const body = await (await call(id)).json();
    expect(body.realtime).toEqual({ triggerRunId: "run_1", token: "tok" });
    expect(createPublicToken).toHaveBeenCalledWith({ scopes: { read: { runs: ["run_1"] } }, expirationTime: "1h" });
  });

  it("?realtime=0 (status check only) gets the status and mints no token", async () => {
    const id = await seed("run_1");
    const body = await (await call(id, "?realtime=0")).json();
    expect(body.status).toBe("running");
    expect(body.realtime).toBeNull();
    expect(createPublicToken).not.toHaveBeenCalled();
  });

  it("owner without a Trigger run id gets realtime null", async () => {
    const id = await seed(null, "queued");
    const body = await (await call(id)).json();
    expect(body.realtime).toBeNull();
    expect(createPublicToken).not.toHaveBeenCalled();
  });

  it("non-owner gets 404 and no token is minted", async () => {
    const id = await seed("run_1");
    state.user = { id: "someone-else" };
    const res = await call(id);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("tok");
    expect(createPublicToken).not.toHaveBeenCalled();
  });

  it("signed out gets 401 and no token", async () => {
    const id = await seed("run_1");
    state.user = null;
    expect((await call(id)).status).toBe(401);
    expect(createPublicToken).not.toHaveBeenCalled();
  });

  it("token creation failure yields realtime null, not an error", async () => {
    const id = await seed("run_1");
    createPublicToken.mockRejectedValue(new Error("nope"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(id);
    expect(res.status).toBe(200);
    expect((await res.json()).realtime).toBeNull();
  });

  it("finished runs get no token", async () => {
    const id = await seed("run_1", "succeeded");
    expect((await (await call(id)).json()).realtime).toBeNull();
  });
});

describe("GET /api/runs/[runId] skipped audit", () => {
  it("a paid audit skipped because its site was paused reads as skipped with its reason, no report", async () => {
    const id = await seed("run_1", "succeeded");
    await state.db.update(runs).set({ error: PAUSED_RUN_MESSAGE }).where(eq(runs.id, id));
    const body = await (await call(id)).json();
    expect(body).toMatchObject({ status: "skipped", error: PAUSED_RUN_MESSAGE, realtime: null });
    expect(body.report).toBeUndefined();
  });
});
