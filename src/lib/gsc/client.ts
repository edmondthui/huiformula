import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { gscDailyTotals, gscWindows, type GscRow } from "@/lib/db/schema";

/** Search Console row limit requested per window; a window with this many rows is truncated. */
export const GSC_ROW_LIMIT = 1000;

/** fetch-shaped seam. Google's endpoints are fixed, so the SSRF-safe fetch is not needed. */
export type GscFetch = (url: string, init?: RequestInit) => Promise<Response>;

export class GscRevokedError extends Error {
  constructor() {
    super("Search Console access was revoked");
    this.name = "GscRevokedError";
  }
}

export interface GscTotals {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscData {
  totals: GscTotals[];
  current: GscRow[];
  previous: GscRow[];
  /** The date ranges actually queried (inclusive, YYYY-MM-DD). */
  windows: { current: GscWindow; previous: GscWindow };
  calls: number;
}

export interface GscWindow {
  start: string;
  end: string;
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DAY_MS = 86_400_000;

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await res.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Short alphanumeric/underscore code only, so a body can never leak through it. */
function code(v: unknown): string {
  return typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : "unknown";
}

export async function refreshAccessToken(args: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: GscFetch;
}): Promise<string> {
  const f = args.fetchImpl ?? fetch;
  const res = await f(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: args.refreshToken,
      client_id: args.clientId,
      client_secret: args.clientSecret,
    }).toString(),
  });
  const body = await readJson(res);
  if (!res.ok) {
    if (body.error === "invalid_grant") throw new GscRevokedError();
    throw new Error(`Google token refresh failed: HTTP ${res.status} ${code(body.error)}`);
  }
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new Error("Google token refresh failed: no access token returned");
  }
  return body.access_token;
}

async function query(
  f: GscFetch,
  accessToken: string,
  property: string,
  body: Record<string, unknown>,
): Promise<{ keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[]> {
  const res = await f(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const json = await readJson(res);
  if (!res.ok) {
    const err = (json.error ?? {}) as { status?: unknown; errors?: { reason?: unknown }[] };
    throw new Error(`Search Console request failed: HTTP ${res.status} ${code(err.status)} ${code(err.errors?.[0]?.reason)}`);
  }
  return Array.isArray(json.rows) ? (json.rows as never) : [];
}

export async function fetchGscData(args: {
  accessToken: string;
  property: string;
  today: string;
  lastStoredDate: string | null;
  fetchImpl?: GscFetch;
}): Promise<GscData> {
  const f = args.fetchImpl ?? fetch;
  const { today } = args;
  const floor = addDays(today, -90);
  const start = args.lastStoredDate ? (addDays(args.lastStoredDate, -3) > floor ? addDays(args.lastStoredDate, -3) : floor) : floor;
  const toRows = (rows: Awaited<ReturnType<typeof query>>): GscRow[] =>
    rows.map((r) => ({ query: r.keys[0], page: r.keys[1], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position }));

  let calls = 0;
  const run = async (body: Record<string, unknown>) => {
    calls += 1;
    return query(f, args.accessToken, args.property, body);
  };

  const windows = {
    current: { start: addDays(today, -30), end: addDays(today, -3) },
    previous: { start: addDays(today, -58), end: addDays(today, -31) },
  };
  const totalsRows = await run({ startDate: start, endDate: addDays(today, -1), dimensions: ["date"] });
  const current = await run({ startDate: windows.current.start, endDate: windows.current.end, dimensions: ["query", "page"], rowLimit: GSC_ROW_LIMIT });
  const previous = await run({ startDate: windows.previous.start, endDate: windows.previous.end, dimensions: ["query", "page"], rowLimit: GSC_ROW_LIMIT });

  return {
    totals: totalsRows.map((r) => ({ date: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    current: toRows(current),
    previous: toRows(previous),
    windows,
    calls,
  };
}

/** Upserts daily totals and replaces both windows. Pass a transaction for atomicity. */
export async function saveGscData(tx: Db, siteId: string, data: GscData, now: Date): Promise<void> {
  if (data.totals.length > 0) {
    await tx
      .insert(gscDailyTotals)
      .values(data.totals.map((t) => ({ siteId, ...t })))
      .onConflictDoUpdate({
        target: [gscDailyTotals.siteId, gscDailyTotals.date],
        set: {
          clicks: sql`excluded.clicks`,
          impressions: sql`excluded.impressions`,
          ctr: sql`excluded.ctr`,
          position: sql`excluded.position`,
        },
      });
  }
  const windows = [
    { window: "current" as const, startDate: data.windows.current.start, endDate: data.windows.current.end, rows: data.current },
    { window: "previous" as const, startDate: data.windows.previous.start, endDate: data.windows.previous.end, rows: data.previous },
  ];
  for (const w of windows) {
    await tx
      .insert(gscWindows)
      .values({ siteId, ...w, fetchedAt: now })
      .onConflictDoUpdate({
        target: [gscWindows.siteId, gscWindows.window],
        set: { startDate: w.startDate, endDate: w.endDate, rows: w.rows, fetchedAt: now },
      });
  }
}
