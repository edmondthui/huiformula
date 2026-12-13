import Link from "next/link";
import { addSite } from "@/app/dashboard/actions";
import { Button } from "@/components/ui/button";
import { BETA_MAX_SITES } from "@/lib/dashboard/add-site";

export type AddSiteReason = "not_beta" | "email_unverified" | "invalid_url" | "site_limit" | "already_added";

const COPY: Record<AddSiteReason, string> = {
  not_beta: "Adding sites is part of the HUI beta.",
  email_unverified: "Verify your email before adding a site.",
  invalid_url: "That doesn't look like a website address.",
  site_limit: `Beta accounts can have up to ${BETA_MAX_SITES} sites.`,
  already_added: "You already added this site.",
};

export function isAddSiteReason(v: unknown): v is AddSiteReason {
  return typeof v === "string" && Object.hasOwn(COPY, v);
}

/** Plain server-action form (works without JS). `reason`/`siteId` come from ?add= and ?site= after a refused add. */
export function AddSiteForm({ reason, siteId }: { reason?: AddSiteReason; siteId?: string }) {
  return (
    <form action={addSite} className="mt-4 space-y-3 rounded-xl border bg-card px-5 py-4">
      <label htmlFor="add-site-url" className="block text-sm font-medium">Add a site</label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id="add-site-url"
          name="url"
          type="text"
          inputMode="url"
          autoComplete="url"
          required
          placeholder="yourdomain.com"
          className="h-10 flex-1 rounded-lg border bg-background px-3 text-sm"
        />
        <Button type="submit">Audit this site</Button>
      </div>
      {reason ? (
        <p role="alert" className="text-sm">
          {COPY[reason]}
          {reason === "already_added" && siteId ? (
            <>
              {" "}
              <Link href={`/sites/${siteId}`} className="font-medium underline underline-offset-4">Open it</Link>.
            </>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
