import robotsParser from "robots-parser";

export const AI_CRAWLERS = ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "CCBot"] as const;

export interface RobotsRules {
  /** True if our user agent (or the `*` group) may fetch this URL. Cross-host URLs are mapped onto the robots origin. */
  isAllowed(url: string): boolean;
  sitemaps: string[];
  blocksAll: boolean;
  blockedAiCrawlers: string[];
}

/** The product token of a UA string: "HUIbot/1.0 (+https://x)" -> "HUIbot". */
export function productToken(userAgent: string): string {
  return userAgent.split(/[/\s]/)[0] || userAgent;
}

/** robots.txt applies per host; map apex/www/http(s) variants of the same site onto the robots origin. */
function onOrigin(url: string, origin: string): string | null {
  try {
    const u = new URL(url);
    const o = new URL(origin);
    u.protocol = o.protocol;
    u.host = o.host;
    return u.toString();
  } catch {
    return null;
  }
}

export function parseRobots(origin: string, raw: string, userAgent: string): RobotsRules {
  const robots = robotsParser(`${origin}/robots.txt`, raw);
  const token = productToken(userAgent);
  const allowedFor = (url: string, ua: string) => {
    const mapped = onOrigin(url, origin);
    return mapped === null ? true : robots.isAllowed(mapped, ua) !== false;
  };
  return {
    isAllowed: (url) => allowedFor(url, token),
    sitemaps: robots.getSitemaps(),
    blocksAll: !allowedFor(`${origin}/`, token),
    blockedAiCrawlers: AI_CRAWLERS.filter((bot) => !allowedFor(`${origin}/`, bot)),
  };
}

export const allowAllRobots: RobotsRules = {
  isAllowed: () => true,
  sitemaps: [],
  blocksAll: false,
  blockedAiCrawlers: [],
};
