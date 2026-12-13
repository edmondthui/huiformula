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
    <p className={cn("flex items-start gap-3 text-sm leading-relaxed text-fog-400", className)}>
      <span className="mt-0.5 shrink-0 rounded-full bg-fog-100 px-2 py-1"><Image src={c.logoSrc} alt="" width={64} height={28} className="h-4 w-auto" /></span>
      <span>
        <span className="font-semibold text-fog-100">{c.customer}</span> {c.headline}{" "}
        {c.shortDisclosure ? <>{c.shortDisclosure} </> : null}
        <Link
          href={c.link}
          className="font-medium text-fog-200 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400"
        >
          Read the case study
        </Link>
      </span>
    </p>
  );
}
