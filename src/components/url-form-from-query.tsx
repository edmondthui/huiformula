"use client";

import { useSearchParams } from "next/navigation";
import { UrlForm } from "./url-form";

/** Landing-page form prefilled from `?url=` (the "request a new free audit for this site" link). */
export function UrlFormFromQuery() {
  const url = useSearchParams().get("url") ?? "";
  return <UrlForm key={url} initialUrl={url} />;
}
