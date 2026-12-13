import Image from "next/image";
import Link from "next/link";
import { cn } from "cn";
import { type CaseStudy, caseStudies as allCaseStudies } from "@/content/proof";

/**
 * One-line proof for marketing pages: the first case study that has a headline and a write-up.
 * Numbers live only in `src/content/proof.ts`. Renders nothing when there is no such story.
 */
export function CaseStudyProof({ items = allCaseStudies, className }: { items?: CaseStudy[]; className?: string }) {
  const c = items.find((x) => x.headline && x.link);
  if (!c || !c.link) return null;
  return (
    <p className={cn("flex items-start gap-3 text-sm leading-relaxed text-muted-foreground", className)}>
      <Image src={c.logoSrc} alt="" width={64} height={28} className="mt-0.5 h-6 w-auto shrink-0" />
      <span>
        <span className="font-medium text-foreground">{c.customer}</span> {c.headline}{" "}
        {c.shortDisclosure ? <>{c.shortDisclosure} </> : null}
        <Link
          href={c.link}
          className="rounded font-medium text-foreground underline underline-offset-4 outline-none hover:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          Read the case study
        </Link>
      </span>
    </p>
  );
}
