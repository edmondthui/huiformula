/** Full audit (owner's key) copy, shared by the server and client components (no server imports here). */
export const NO_KEY_AUDIT_MESSAGE = "Add your AI key to run a full audit.";
export const OVER_CAP_AUDIT_MESSAGE = "A full audit would go over your monthly token limit.";
/** The same, for an owner on HUI's free key (they set no limit themselves). */
export const HOUSE_OVER_CAP_AUDIT_MESSAGE = "A full audit would go over this month's limit on HUI's free AI model. Add your own AI key to keep going.";
/** A paid audit run the worker finds over the monthly cap fails with this. */
export const OVER_CAP_RUN_MESSAGE = "This audit would go over your monthly token limit.";
