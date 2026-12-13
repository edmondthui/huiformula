export const LOCKED_COPY = "This is part of the HUI beta. Ask hello@postearthholdings.com to join.";

/** Shown in place of a beta-only tab to a signed-in user who is not on the beta list. Reused by every gated tab. */
export function LockedTab({ title }: { title: string }) {
  return (
    <section className="space-y-2">
      <h2 className="font-heading text-xl font-semibold">{title}</h2>
      <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">{LOCKED_COPY}</p>
    </section>
  );
}
