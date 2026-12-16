import Link from "next/link";
import { Notice, TEXT_LINK } from "@/components/app/ui";

/** What a paying account with no key of its own is told: its AI work runs on HUI's free model. */
export const HOUSE_KEY_COPY =
  "Your AI work is running on HUI's free AI key, which uses a free Google model. For best results, add your own AI key and pick the model you want.";

/** The house-key notice, with a link to add a key (left out on the AI key page itself). */
export function HouseKeyNotice({ link = true, className }: { link?: boolean; className?: string }) {
  return (
    <Notice tone="info" className={className}>
      {HOUSE_KEY_COPY}
      {link ? (
        <>
          {" "}
          <Link href="/account/ai" className={TEXT_LINK}>Add your AI key</Link>
        </>
      ) : null}
    </Notice>
  );
}
