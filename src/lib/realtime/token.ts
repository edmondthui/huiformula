import { auth } from "@trigger.dev/sdk";

export interface RunRealtime {
  triggerRunId: string;
  token: string;
}

/** Read-only token scoped to a single Trigger run. Call only after ownership of the HUI run is verified. */
export function createRunRealtimeToken(triggerRunId: string): Promise<string> {
  return auth.createPublicToken({ scopes: { read: { runs: [triggerRunId] } }, expirationTime: "1h" });
}

/** Realtime credentials for an owned run, or null (no Trigger run yet, or the token could not be made). Never throws. */
export async function realtimeForRun(triggerRunId: string | null): Promise<RunRealtime | null> {
  if (!triggerRunId) return null;
  try {
    return { triggerRunId, token: await createRunRealtimeToken(triggerRunId) };
  } catch (err) {
    // Message only: never log the error object, which could carry request details.
    console.error("HUI realtime token creation failed:", err instanceof Error ? err.name : "unknown error");
    return null;
  }
}
