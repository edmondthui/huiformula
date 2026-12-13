import Link from "next/link";

const QUESTIONS: { q: string; a: React.ReactNode }[] = [
  {
    q: "Will HUI break my site?",
    a: "Not without your OK. By default HUI shows you each change and waits for your approval before it goes live. The free audit only reads your public pages and changes nothing.",
  },
  {
    q: "Do I need my own AI key?",
    a: "Not for the free audit. For ongoing fixes and articles, yes: you connect a key from the AI provider you prefer, pay that provider directly, and HUI never adds a markup.",
  },
  {
    q: "Which websites does it work with?",
    a: "The audit works on any public website. Fixing and publishing start with WordPress, with more platforms to follow.",
  },
  {
    q: "What does it cost?",
    a: (
      <>
        The audit is free, with no card. Paid plans will be a flat price based on how many sites you run (1, 5 or 25), and
        they are coming soon. You can join the waitlist on the{" "}
        <Link href="/pricing" className="rounded underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
          pricing page
        </Link>
        .
      </>
    ),
  },
];

/** Objection handling, answered plainly. Native <details> keeps it accessible without JS. */
export function Faq() {
  return (
    <section aria-labelledby="faq-heading" className="border-t">
      <div className="mx-auto grid w-full max-w-5xl gap-10 px-5 py-16 sm:py-20 md:grid-cols-[0.8fr_1.2fr]">
        <h2 id="faq-heading" className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
          Fair questions
        </h2>
        <div className="divide-y border-y">
          {QUESTIONS.map(({ q, a }) => (
            <details key={q} className="group py-5">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                {q}
                <span aria-hidden className="text-xl leading-none text-muted-foreground transition-transform duration-150 ease-out group-open:rotate-45 motion-reduce:transition-none">
                  +
                </span>
              </summary>
              <p className="mt-3 max-w-prose text-muted-foreground">{a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
