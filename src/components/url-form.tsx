"use client";

import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { cn } from "cn";
import { buttonVariants } from "@/components/ui/button";

/** The one primary call to action on the marketing pages. Every CTA repeats this exact wording. */
export const PRIMARY_CTA_LABEL = "Get my free SEO audit";

/** id of the homepage hero's address field; repeated CTAs scroll to and focus it. */
export const HERO_URL_INPUT_ID = "url";

export function UrlForm({
  initialError,
  initialUrl = "",
  inputId = HERO_URL_INPUT_ID,
}: {
  initialError?: string;
  initialUrl?: string;
  /** Must be unique when more than one form is on a page. */
  inputId?: string;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(initialUrl);
  const [error, setError] = useState(initialError ?? "");
  const errorId = `${inputId}-error`;

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const value = url.trim();
    if (!value) {
      setError("Enter the address of the site you want audited.");
      return;
    }
    setError("");
    router.push(`/start?url=${encodeURIComponent(value)}`);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="w-full max-w-xl">
      <label htmlFor={inputId} className="sr-only">Website address</label>
      <div className="glass flex flex-col gap-2 rounded-3xl p-1.5 transition-colors focus-within:border-accent-500/50 sm:flex-row sm:rounded-full">
        <input
          id={inputId}
          name="url"
          type="text"
          inputMode="url"
          autoComplete="url"
          placeholder="yourwebsite.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className="h-13 min-w-0 flex-1 rounded-full bg-transparent px-5 text-base text-fog-100 outline-none placeholder:text-fog-500 focus-visible:outline-none"
        />
        <button type="submit" className={cn(buttonVariants({ variant: "cta", size: "cta" }))}>
          {PRIMARY_CTA_LABEL}
          <ArrowRight aria-hidden />
        </button>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="mt-2 px-5 text-sm text-destructive">{error}</p>
      ) : null}
    </form>
  );
}
