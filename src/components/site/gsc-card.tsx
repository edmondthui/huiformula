import type { SiteView } from "@/lib/daily/view";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DisconnectButton } from "./disconnect-button";

export type GscFlash = "connected" | "no_property" | "scope_denied" | "error";

const FLASH_COPY: Record<GscFlash, string> = {
  connected: "Search Console is connected.",
  no_property: "Connected, but this Google account has no verified Search Console property for this site. Add the site in Search Console, then reconnect.",
  scope_denied: "Google didn't grant Search Console access. Reconnect and leave the Search Console box ticked.",
  error: "Something went wrong connecting Search Console. Try again.",
};

export function parseGscFlash(v: string | string[] | undefined): GscFlash | null {
  const s = Array.isArray(v) ? v[0] : v;
  return s === "connected" || s === "no_property" || s === "scope_denied" || s === "error" ? s : null;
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
  gsc,
  flash,
  properties,
  propertiesFailed,
  pickAction,
}: {
  siteId: string;
  gsc: SiteView["gsc"];
  flash: GscFlash | null;
  /** Verified properties from Google, loaded server-side; only for pick_property. */
  properties?: string[] | null;
  propertiesFailed?: boolean;
  pickAction: (formData: FormData) => void | Promise<void>;
}) {
  return (
    <section aria-label="Search Console" className="rounded-xl border bg-card px-5 py-4 text-sm">
      <h3 className="font-medium">Search Console</h3>
      {flash ? (
        <p role="status" className={cn("mt-2", flash === "connected" ? "text-foreground" : "text-amber-900")}>
          {FLASH_COPY[flash]}
        </p>
      ) : null}
      {gsc.state === "coming_soon" ? (
        <p className="mt-1 text-muted-foreground">Search Console: coming soon. HUI runs your daily checks without it for now.</p>
      ) : null}
      {gsc.state === "connect" ? (
        <div className="mt-2 space-y-3">
          <p className="text-muted-foreground">Connect read-only Search Console access to see clicks, impressions, lost queries and quick wins.</p>
          <ConnectLink siteId={siteId} label="Connect Search Console" />
        </div>
      ) : null}
      {gsc.state === "pick_property" ? (
        <div className="mt-2 space-y-3">
          <p className="text-muted-foreground">
            {gsc.googleEmail ? `Connected as ${gsc.googleEmail}. ` : ""}Choose the property to use for this site.
          </p>
          {propertiesFailed ? (
            <p role="alert" className="text-amber-900">Could not load your Search Console properties. Reload to try again.</p>
          ) : properties && properties.length > 0 ? (
            <form action={pickAction} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="siteId" value={siteId} />
              <label htmlFor="gsc-property" className="sr-only">Search Console property</label>
              <select id="gsc-property" name="property" required className="h-8 min-w-0 rounded-lg border bg-background px-2 text-sm">
                {properties.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <button type="submit" className={cn(buttonVariants({ variant: "default" }))}>Use this property</button>
            </form>
          ) : (
            <p className="text-muted-foreground">No verified properties found for this Google account.</p>
          )}
          <DisconnectButton siteId={siteId} />
        </div>
      ) : null}
      {gsc.state === "connected" ? (
        <div className="mt-2 space-y-3">
          <p>
            Connected{gsc.googleEmail ? <> as <span className="font-medium">{gsc.googleEmail}</span></> : null}
            {gsc.property ? <>, property <span className="break-all font-medium">{gsc.property}</span></> : null}.
          </p>
          <DisconnectButton siteId={siteId} />
        </div>
      ) : null}
      {gsc.state === "revoked" ? (
        <div className="mt-2 space-y-3">
          <p className="text-amber-900">Search Console access was revoked or has stopped working. Reconnect to bring back search data.</p>
          <div className="flex flex-wrap gap-2">
            <ConnectLink siteId={siteId} label="Reconnect Search Console" />
            <DisconnectButton siteId={siteId} />
          </div>
        </div>
      ) : null}
    </section>
  );
}
