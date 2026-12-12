import type { Db } from "@/lib/db/client";
import { requestFreeAudit, type FreeAuditDecision } from "./gate";

export interface FreeAuditHandlerDeps {
  getUser: (headers: Headers) => Promise<{ id: string; email: string; emailVerified: boolean } | null>;
  db: Db;
  enqueue: (runId: string) => Promise<void>;
  dailyTokenCap: () => number;
  now: () => Date;
}

const DENIAL_STATUS = {
  email_unverified: 403,
  invalid_url: 400,
  domain_used: 409,
  account_used: 409,
  ip_limit: 429,
} as const;

/** First hop of x-forwarded-for (set by the platform proxy), else "unknown". */
export function clientIp(headers: Headers): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

export function statusFor(decision: FreeAuditDecision): number {
  if (decision.kind === "denied") return DENIAL_STATUS[decision.reason];
  return decision.kind === "queued" ? 202 : 200;
}

/** POST /api/free-audit { url } -> decision JSON. 401 unauthenticated, 400 bad body. */
export async function handleFreeAudit(req: Request, deps: FreeAuditHandlerDeps): Promise<Response> {
  const user = await deps.getUser(req.headers);
  if (!user) return Response.json({ error: "unauthenticated" }, { status: 401 });

  let url: unknown;
  try {
    url = ((await req.json()) as { url?: unknown } | null)?.url;
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  if (typeof url !== "string") return Response.json({ error: "invalid_body" }, { status: 400 });

  const decision = await requestFreeAudit({
    db: deps.db,
    user,
    rawUrl: url,
    ip: clientIp(req.headers),
    now: deps.now(),
    dailyTokenCap: deps.dailyTokenCap(),
    enqueue: deps.enqueue,
  });
  return Response.json(decision, { status: statusFor(decision) });
}
