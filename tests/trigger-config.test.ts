import { describe, expect, it } from "vitest";
import { WORKER_ENV } from "../trigger.config";

describe("worker env", () => {
  it("syncs everything gscClient() and the token vault need on the worker", () => {
    for (const name of ["GSC_GOOGLE_CLIENT_ID", "GSC_GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "HUI_MASTER_KEY", "HUI_BETA_EMAILS"]) {
      expect(WORKER_ENV).toContain(name);
    }
  });

  it("syncs the Stripe key the nightly Agency extra-site sweep needs, and never the webhook secret", () => {
    expect(WORKER_ENV).toContain("STRIPE_SECRET_KEY");
    expect(WORKER_ENV).not.toContain("STRIPE_WEBHOOK_SECRET");
  });
});
