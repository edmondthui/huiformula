import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";
import { handleFreeAudit } from "@/lib/free-audit/handler";

// Reads the request's headers/session, so it is dynamic by nature (no module-level dynamic reads).
export async function POST(req: Request): Promise<Response> {
  return handleFreeAudit(req, {
    getUser: getSessionUser,
    db,
    enqueue: enqueueAuditRunFromWeb,
    dailyTokenCap: getDailyTokenCap,
    now: () => new Date(),
  });
}
