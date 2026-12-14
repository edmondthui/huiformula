import { disconnectWp } from "@/app/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";
import { PLUGIN_MISSING_MESSAGE, type ConnectionSummary } from "@/lib/connectors/connections";
import type { SeoPlugin } from "@/lib/connectors/wordpress";
import { CHANGE_TYPE_LABEL, CHANGE_TYPES, SITE_WIDE, type ChangeType } from "@/lib/queue/types";
import { ConnectWpForm } from "./connect-wp-form";

export const MANUAL_COPY = "HUI shows each fix for you to copy into your site.";
/** Shown when the connected user can't change site settings (no site-wide type is available). */
export const NOT_ADMIN_NOTE =
  "This WordPress user isn't an Administrator, so HUI can't change the tagline, robots.txt, llms.txt or title templates. Connect an Administrator account to let HUI change them.";
export const PLUGIN_ZIP = "/downloads/hui-connector.zip";

/**
 * Types listed under "Whole site": `SITE_WIDE`, plus `redirect`, whose target is the site
 * (`siteTarget()` with a `fromPath`) rather than one post or page.
 */
export const WHOLE_SITE_TYPES: ChangeType[] = [...SITE_WIDE, "redirect"];

const SEO_PLUGIN_LABEL: Record<SeoPlugin, string> = {
  yoast: "Yoast SEO",
  rankmath: "Rank Math",
  aioseo: "All in One SEO",
  none: "None found",
};

const ordered = (types: ChangeType[]) => CHANGE_TYPES.filter((t) => types.includes(t));

function formatDate(d: Date | null): string {
  return d ? d.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" : "Not yet";
}

/** What the owner should know or do next about an active connection. */
export function connectionNotes(s: ConnectionSummary): string[] {
  const notes: string[] = [];
  if (!s.pluginInstalled) notes.push(PLUGIN_MISSING_MESSAGE);
  else if (s.note) notes.push(s.note);
  if (!s.capabilities.some((t) => SITE_WIDE.includes(t))) notes.push(NOT_ADMIN_NOTE);
  return notes;
}

function PluginDownload() {
  return (
    <p className="text-sm text-muted-foreground">
      For SEO titles, descriptions, canonicals, search visibility, structured data, redirects, URL changes, robots.txt, llms.txt and title
      templates, install the{" "}
      <a href={PLUGIN_ZIP} className="underline underline-offset-4" download>
        HUI Connector plugin (.zip)
      </a>{" "}
      in WordPress under Plugins → Add New → Upload Plugin.
    </p>
  );
}

function TypeList({ label, types }: { label: string; types: ChangeType[] }) {
  if (types.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-medium">{label}</h4>
      <ul aria-label={label} className="flex flex-wrap gap-1.5">
        {types.map((t) => (
          <li key={t} className="rounded-md border px-2 py-0.5 text-xs">{CHANGE_TYPE_LABEL[t]}</li>
        ))}
      </ul>
    </div>
  );
}

function DisconnectForm({ siteId }: { siteId: string }) {
  return (
    <form action={disconnectWp.bind(null, siteId)}>
      <Button type="submit" variant="outline" size="sm">Disconnect</Button>
    </form>
  );
}

/**
 * Settings → Connection. Takes only the secret-free `ConnectionSummary`. Manual (or
 * disconnected): the connect form. Connected: what the connection can do. Broken: the error,
 * the form to connect again, and Disconnect.
 */
export function ConnectionCard({ siteId, siteUrl, summary }: { siteId: string; siteUrl: string; summary: ConnectionSummary | null }) {
  const live = summary && summary.status !== "disconnected" ? summary : null;

  if (!live) {
    return (
      <div className="space-y-4 rounded-xl border bg-card px-5 py-5">
        <p className="text-sm">{MANUAL_COPY}</p>
        <h3 className="font-heading text-base font-semibold">Connect WordPress</h3>
        <ConnectWpForm siteId={siteId} defaultUrl={summary?.wpUrl ?? siteUrl} defaultUser={summary?.wpUser ?? ""} />
        <PluginDownload />
      </div>
    );
  }

  if (live.status === "error") {
    return (
      <div className="space-y-4 rounded-xl border bg-card px-5 py-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Status</dt>
          <dd>Not working</dd>
          <dt className="text-muted-foreground">WordPress user</dt>
          <dd>{live.wpUser}</dd>
        </dl>
        <p role="alert" className="text-sm">{live.lastError ?? "The WordPress connection stopped working."}</p>
        <p className="text-sm text-muted-foreground">{MANUAL_COPY} Connect again to let HUI apply fixes.</p>
        <ConnectWpForm siteId={siteId} defaultUrl={live.wpUrl} defaultUser={live.wpUser} />
        <DisconnectForm siteId={siteId} />
      </div>
    );
  }

  const types = ordered(live.capabilities);
  const pages = types.filter((t) => !WHOLE_SITE_TYPES.includes(t));
  const wholeSite = types.filter((t) => WHOLE_SITE_TYPES.includes(t));
  const notes = connectionNotes(live);

  return (
    <div className="space-y-4 rounded-xl border bg-card px-5 py-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Status</dt>
        <dd>Connected</dd>
        <dt className="text-muted-foreground">WordPress user</dt>
        <dd>{live.wpUser}</dd>
        <dt className="text-muted-foreground">SEO plugin</dt>
        <dd>{live.seoPlugin ? SEO_PLUGIN_LABEL[live.seoPlugin] : "Unknown"}</dd>
        <dt className="text-muted-foreground">HUI Connector plugin</dt>
        <dd>{live.pluginVersion ?? "Not installed"}</dd>
        <dt className="text-muted-foreground">Last checked</dt>
        <dd>{formatDate(live.lastCheckedAt)}</dd>
      </dl>
      {notes.map((n) => (
        <p key={n} className="rounded-lg border px-3 py-2 text-sm">{n}</p>
      ))}
      {!live.pluginInstalled || live.note ? <PluginDownload /> : null}
      <div className="space-y-3">
        <h3 className="font-heading text-base font-semibold">One-click fixes</h3>
        {types.length === 0 ? (
          <p className="text-sm text-muted-foreground">{MANUAL_COPY}</p>
        ) : (
          <>
            <TypeList label="Pages" types={pages} />
            <TypeList label="Whole site" types={wholeSite} />
          </>
        )}
      </div>
      <DisconnectForm siteId={siteId} />
    </div>
  );
}
