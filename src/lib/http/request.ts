/**
 * Shared guards for HUI's JSON API routes (waitlist, free audit, GSC disconnect).
 *
 * Requiring `application/json` means a cross-site page can't reach these routes with a plain HTML
 * form (JSON needs a CORS preflight, which we never answer). The Origin check covers the rest:
 * browsers always send Origin on cross-origin POSTs, so a mismatch is rejected.
 */

/**
 * Client IP for rate limiting. `x-real-ip` is set by Vercel's edge and can't be spoofed there.
 * Otherwise the LAST x-forwarded-for hop: that's the address our nearest proxy appended, while
 * earlier hops are whatever the client claimed. "unknown" when neither header is set.
 */
export function clientIp(headers: Headers): string {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return hops.at(-1) ?? "unknown";
}

function isJson(contentType: string | null): boolean {
  return (contentType ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Hosts a same-origin request can come from: the configured app URL and the host it was sent to. */
function allowedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const configured = process.env.BETTER_AUTH_URL?.trim();
  const configuredHost = configured ? hostOf(configured) : null;
  if (configuredHost) hosts.add(configuredHost);
  // The request's own host covers preview deploys and local dev. A cross-site attacker can't change
  // it: the victim's browser addresses the request to us.
  const host = req.headers.get("host")?.trim().toLowerCase();
  if (host) hosts.add(host);
  const urlHost = hostOf(req.url);
  if (urlHost) hosts.add(urlHost);
  return hosts;
}

/**
 * Returns a 415/403 Response to send back, or null when the request may proceed.
 * 415 unless the body is declared JSON; 403 when Origin is present and isn't this app.
 */
export function rejectUnlessJsonSameOrigin(req: Request): Response | null {
  if (!isJson(req.headers.get("content-type"))) {
    return Response.json({ error: "unsupported_media_type" }, { status: 415 });
  }
  const forbidden = () => Response.json({ error: "forbidden_origin" }, { status: 403 });
  if (req.headers.get("sec-fetch-site") === "cross-site") return forbidden();
  const origin = req.headers.get("origin");
  if (origin === null) return null;
  const originHost = hostOf(origin);
  if (!originHost || !allowedHosts(req).has(originHost)) return forbidden();
  return null;
}
