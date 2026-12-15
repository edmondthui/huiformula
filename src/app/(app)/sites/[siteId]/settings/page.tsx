import { Suspense } from "react";
import { SettingsContent } from "@/components/site/settings-content";

export default function SettingsPage(props: PageProps<"/sites/[siteId]/settings">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading settings.</p>}>
      <SettingsContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}
