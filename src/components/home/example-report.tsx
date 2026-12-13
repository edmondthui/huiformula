const ROWS: [string, string | null][] = [
  ["Technical", "84"],
  ["On-page", "71"],
  ["Content", "66"],
  ["Speed", null],
];

/** A static sample of the real report UI. Labelled as an example; the numbers are not a customer's. */
export function ExampleReport() {
  return (
    <figure className="rounded-3xl border bg-card p-6 shadow-[0_1px_2px_oklch(0.2_0.05_270/0.04),0_8px_24px_-12px_oklch(0.2_0.05_270/0.12)]">
      <figcaption className="text-sm text-muted-foreground">Example report</figcaption>
      <div className="mt-4 flex items-center gap-5">
        <div className="relative size-24 shrink-0" aria-hidden>
          <svg viewBox="0 0 120 120" className="size-full -rotate-90">
            <circle cx="60" cy="60" r="52" fill="none" stroke="var(--muted)" strokeWidth="10" />
            <circle cx="60" cy="60" r="52" fill="none" stroke="oklch(0.66 0.16 110)" strokeWidth="10" strokeLinecap="round" strokeDasharray="226 327" />
          </svg>
          <span className="absolute inset-0 flex items-center justify-center font-heading text-3xl font-semibold">69</span>
        </div>
        <div>
          <p className="font-medium">
            <span className="sr-only">Overall score 69 out of 100. </span>yourwebsite.com
          </p>
          <span className="mt-1 inline-block rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-900">Partial</span>
        </div>
      </div>
      <ul className="mt-6 space-y-2.5 text-sm">
        {ROWS.map(([name, v]) => (
          <li key={name} className="flex items-center justify-between border-b pb-2 last:border-0">
            <span>{name}</span>
            {v ? <span className="font-medium tabular-nums">{v}</span> : <span className="italic text-muted-foreground">Not measured</span>}
          </li>
        ))}
      </ul>
    </figure>
  );
}
