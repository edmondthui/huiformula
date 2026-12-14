import type { ChangeTarget, ChangeType } from "@/lib/queue/types";

/**
 * `ok: true, value: null` means "read fine, nothing set" (no meta description, no HUI block,
 * no robots.txt). A value that could not be read is `ok: false`, never an empty string.
 */
export type ReadResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: string; transient: boolean };

export interface Connector {
  platform: "wordpress" | "manual";
  supports(type: ChangeType, target?: ChangeTarget): boolean;
  resolve(url: string): Promise<ChangeTarget>;
  read(type: ChangeType, target: ChangeTarget): Promise<ReadResult>;
  /** `value: null` clears the field (back to "nothing set"), which is how an undo restores a null. */
  write?(type: ChangeType, target: ChangeTarget, value: string | null): Promise<void>;
}

export class ConnectorError extends Error {
  readonly transient: boolean;
  readonly authFailed: boolean;

  constructor(message: string, opts: { transient?: boolean; authFailed?: boolean } = {}) {
    super(message);
    this.name = "ConnectorError";
    this.transient = opts.transient ?? false;
    this.authFailed = opts.authFailed ?? false;
  }
}
