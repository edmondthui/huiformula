import Link from "next/link";

export const LOCKED_COPY = "This is part of a paid plan.";
export const INACTIVE_COPY = "Your plan is inactive. Your data is kept.";

const LINK = "font-medium underline underline-offset-2";

/** Shown in place of a paid tab to a signed-in user without paid access. `inactive`: they had a plan that ended, so offer Reactivate. */
export function LockedTab({ title, inactive = false }: { title: string; inactive?: boolean }) {
  return (
    <section className="space-y-2">
      <h2 className="font-heading text-xl font-semibold">{title}</h2>
      <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">
        {inactive ? INACTIVE_COPY : LOCKED_COPY}{" "}
        {inactive ? (
          <Link href="/dashboard/billing" className={LINK}>Reactivate</Link>
        ) : (
          <Link href="/pricing" className={LINK}>See plans</Link>
        )}
      </p>
    </section>
  );
}
