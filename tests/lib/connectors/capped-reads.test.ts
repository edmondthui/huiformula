import { describe, expect, it } from "vitest";
import { livePageFetcher } from "@/lib/connectors/registry";
import { REST_MAX_BYTES, TOO_LARGE_MESSAGE, wpClient } from "@/lib/connectors/wp-client";
import type { FetchLike } from "@/lib/crawl/safe-fetch";

/** A body that never ends: reading it whole (res.text()) would never return. */
function endless(contentType: string): { res: Response; pulled: () => number } {
  let bytes = 0;
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      bytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
  return { res: new Response(body, { status: 200, headers: { "content-type": contentType } }), pulled: () => bytes };
}

describe("capped reads", () => {
  it("livePageFetcher refuses a page over 5 MB without reading it all", async () => {
    const page = endless("text/html");
    const fetch: FetchLike = async () => page.res;
    await expect(livePageFetcher(fetch)("https://shop.example/")).rejects.toThrow("page too large");
    expect(page.pulled()).toBeLessThan(6_000_000);
  });

  it("livePageFetcher still returns a normal page", async () => {
    const fetch: FetchLike = async () => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
    expect(await livePageFetcher(fetch)("https://shop.example/")).toBe("<html>ok</html>");
  });

  it("the WordPress client refuses a REST reply over the cap without reading it all", async () => {
    const reply = endless("application/json");
    const fetch: FetchLike = async () => reply.res;
    const client = wpClient({ wpUrl: "https://shop.example", wpUser: "u", password: "p" }, fetch);
    await expect(client.get("/wp/v2/posts")).rejects.toThrow(TOO_LARGE_MESSAGE);
    expect(reply.pulled()).toBeLessThan(REST_MAX_BYTES + 200_000);
  });

  it("the WordPress client cuts off a huge public file", async () => {
    const file = endless("text/plain");
    const fetch: FetchLike = async () => file.res;
    const client = wpClient({ wpUrl: "https://shop.example", wpUser: "u", password: "p" }, fetch);
    const { status, text } = await client.getPublic("/robots.txt");
    expect(status).toBe(200);
    expect(text.length).toBe(200_000);
  });
});
