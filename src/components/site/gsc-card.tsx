import type { SiteView } from "@/lib/daily/view";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DisconnectButton } from "./disconnect-button";

export type GscFlash = "connected" | "no_property" | "scope_denied" | "error";

const FLASH_COPY: Record<GscFlash, string> = {
  connected: "Search Console is connected.",
  no_property: "Choose which Search Console property belongs to this site.",
  scope_denied: "Google didn't grant Search Console access. Reconnect and leave the Search Console box ticked.",
  error: "Something went wrong connecting Search Console. Try again.",
};

export function parseGscFlash(v: string | string[] | undefined): GscFlash | null {
  const s = Array.isArray(v) ? v[0] : v;
  return s === "connected" || s === "no_property" || s === "scope_denied" || s === "error" ? s : null;
}

/** connected / no_property only make sense for the matching state; stale URLs must not show a false status. */
export function visibleFlash(flash: GscFlash | null, state: SiteView["gsc"]["state"]): GscFlash | null {
  if (flash === "connected") return state === "connected" ? flash : null;
  if (flash === "no_property") return state === "pick_property" ? flash : null;
  return flash;
}

/** Properties for this domain first (domain property, then URL-prefix properties on the domain or a subdomain), then the rest. */
export function sortProperties(domain: string, properties: string[]): string[] {
  const d = domain.toLowerCase();
  const matches = (p: string): number => {
    const v = p.toLowerCase();
    if (v === `sc-domain:${d}`) return 0;
    if (v.startsWith("sc-domain:")) return 2;
    try {
      const host = new URL(v).hostname;
      return host === d || host.endsWith(`.${d}`) ? 1 : 2;
    } catch {
      return 2;
    }
  };
  return properties.map((p, i) => ({ p, i, r: matches(p) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.p);
}

/** Connect is a GET to /api/gsc/connect, so it is a link styled as a button. */
function ConnectLink({ siteId, label }: { siteId: string; label: string }) {
  return (
    <a href={`/api/gsc/connect?siteId=${encodeURIComponent(siteId)}`} className={cn(buttonVariants({ variant: "default", size: "default" }))}>
      {label}
    </a>
  );
}

export function GscCard({
  siteId,
  domain,
  gsc,
  flash: rawFlash,
  properties,
  propertiesFailed,
  pickAction,
}: {
  siteId: string;
  domain: string;
  gsc: SiteView["gsc"];
  flash: GscFlash | null;
  /** Verified properties from Google, loaded server-side; only for pick_property. */
  properties?: string[] | null;
  propertiesFailed?: boolean;
  pickAction: (formData: FormData) => void | Promise<void>;
}) {
  const flash = visibleFlash(rawFlash, gsc.state);
  return (
    <section aria-label="Search Console" className="rounded-2xl border border-ink-700 bg-ink-900 px-5 py-4 text-sm text-fog-200">
      <h3 className="font-semibold text-fog-100">Search Console</h3>
      {flash ? (
        <p role="status" className={cn("mt-2", flash === "connected" ? "text-emerald-300" : "text-amber-300")}>
          {FLASH_COPY[flash]}
        </p>
      ) : null}
      {gsc.state === "coming_soon" ? (
        <p className="mt-1 text-fog-400">Search Console: coming soon. HUI runs your daily checks without it for now.</p>
      ) : null}
      {gsc.state === "connect" ? (
        <div className="mt-2 space-y-3">
          <p className="text-fog-400">Connect read-only Search Console access to see clicks, impressions, lost queries and quick wins.</p>
          <ConnectLink siteId={siteId} label="Connect Search Console" />
        </div>
      ) : null}
      {gsc.state === "pick_property" ? (
        <div className="mt-2 space-y-3">
          <p className="text-fog-400">
            {gsc.googleEmail ? `Connected as ${gsc.googleEmail}. ` : ""}Choose the property to use for this site.
          </p>
          {propertiesFailed ? (
            <p role="alert" className="text-amber-300">Could not load your Search Console properties. Reload to try again.</p>
          ) : properties && properties.length > 0 ? (
            <form action={pickAction} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="siteId" value={siteId} />
              <label htmlFor="gsc-property" className="sr-only">Search Console property</label>
              <select id="gsc-property" name="property" required className="h-8 min-w-0 rounded-lg border border-ink-600 bg-ink-950 px-2 text-sm text-fog-100">
                {sortProperties(domain, properties).map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <button type="submit" className={cn(buttonVariants({ variant: "default" }))}>Use this property</button>
            </form>
          ) : (
            <p className="text-fog-400">No verified properties found for this Google account.</p>
          )}
          <DisconnectButton siteId={siteId} />
        </div>
      ) : null}
      {gsc.state === "connected" ? (
        <div className="mt-2 space-y-3">
          <p>
            Connected{gsc.googleEmail ? <> as <span className="font-medium text-fog-100">{gsc.googleEmail}</span></> : null}
            {gsc.property ? <>, property <span className="break-all font-mono text-xs text-fog-100">{gsc.property}</span></> : null}.
          </p>
          <DisconnectButton siteId={siteId} />
        </div>
      ) : null}
      {gsc.state === "revoked" ? (
        <div className="mt-2 space-y-3">
          <p className="text-amber-300">Search Console access was revoked or has stopped working. Reconnect to bring back search data.</p>
          <div className="flex flex-wrap gap-2">
            <ConnectLink siteId={siteId} label="Reconnect Search Console" />
            <DisconnectButton siteId={siteId} />
          </div>
        </div>
      ) : null}
    </section>
  );
}
