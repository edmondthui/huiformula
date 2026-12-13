import { schedules } from "@trigger.dev/sdk";

/** The declarative schedule only the HUI production project has; proves the key points at HUI. */
const PROBE_TASK = "release-queued-free-audits";

export class TriggerMisconfiguredError extends Error {
  constructor() {
    super("Trigger.dev key does not belong to the HUI production project");
    this.name = "TriggerMisconfiguredError";
  }
}

let verified = false;
let inflight: Promise<void> | null = null;

async function probe(): Promise<void> {
  try {
    for await (const schedule of schedules.list({ perPage: 100 })) {
      if (schedule.task === PROBE_TASK) return;
    }
  } catch {
    // Auth error or API failure: handled the same as "not found". Never log the error (may echo the key).
  }
  console.error("Trigger.dev key does not belong to the HUI production project; audits cannot start");
  throw new TriggerMisconfiguredError();
}

/**
 * Website-side guard (not for use inside a Trigger task): before the first trigger in this
 * process, require that the configured TRIGGER_SECRET_KEY sees HUI's own schedule. Success is
 * cached per process; failures are not, so the next request re-checks.
 */
export async function assertTriggerProject(): Promise<void> {
  if (verified) return;
  inflight ??= probe().then(
    () => {
      verified = true;
    },
    (err) => {
      inflight = null;
      throw err;
    },
  );
  return inflight;
}
