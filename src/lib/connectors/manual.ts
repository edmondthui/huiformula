/**
 * Manual connector: HUI can't write, the owner makes the change; reads come from the live
 * page. `fetchPage` returns the body, or null when the URL has no content (404 etc.); it
 * should throw when the request itself failed, so a network error is never read as
 * "no robots.txt".
 */
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { NOT_READABLE_FROM_HTML, NOT_READABLE_REASON, readHtmlField } from "./html-fields";
import type { Connector, ReadResult } from "./types";

export function manualConnector(fetchPage: (url: string) => Promise<string | null>): Connector {
  async function read(type: ChangeType, target: ChangeTarget): Promise<ReadResult> {
    if (NOT_READABLE_FROM_HTML.includes(type)) {
      return { ok: false, reason: NOT_READABLE_REASON, transient: false };
    }
    try {
      if (type === "robots_txt" || type === "llms_txt") {
        const file = type === "robots_txt" ? "robots.txt" : "llms.txt";
        const text = await fetchPage(new URL(`/${file}`, target.url).toString());
        return { ok: true, value: text };
      }
      const html = await fetchPage(target.url);
      if (html === null) return { ok: false, reason: "Could not load the page.", transient: true };
      const r = readHtmlField(type, target, html);
      return r.ok ? r : { ok: false, reason: r.reason, transient: false };
    } catch {
      return { ok: false, reason: "Could not load the page.", transient: true };
    }
  }

  return {
    platform: "manual",
    supports: () => true,
    resolve: async (url) => ({ url, objectType: null, objectId: null }),
    read,
  };
}
