import { Suspense } from "react";
import { APP_PAD } from "@/components/app/ui";
import { ShopifyLinkContent } from "@/components/site/shopify-link-content";

export default function ShopifyLinkPage(props: PageProps<"/shopify/link">) {
  return (
    <main className={`mx-auto w-full max-w-2xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading.</p>}>
        <ShopifyLinkContent searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
