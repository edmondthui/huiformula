"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function UrlForm({ initialError, initialUrl = "" }: { initialError?: string; initialUrl?: string }) {
  const router = useRouter();
  const [url, setUrl] = useState(initialUrl);
  const [error, setError] = useState(initialError ?? "");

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
      <label htmlFor="url" className="sr-only">Website address</label>
      <div className="flex flex-col gap-2 rounded-2xl border bg-card p-2 shadow-sm focus-within:ring-3 focus-within:ring-ring/40 sm:flex-row">
        <input
          id="url"
          name="url"
          type="text"
          inputMode="url"
          autoComplete="url"
          placeholder="yourwebsite.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "url-error" : undefined}
          className="h-12 flex-1 bg-transparent px-4 text-base outline-none placeholder:text-muted-foreground/70"
        />
        <button
          type="submit"
          className="h-12 rounded-xl bg-primary px-6 text-sm font-medium text-primary-foreground outline-none transition-colors hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/60"
        >
          Audit my site free
        </button>
      </div>
      {error ? (
        <p id="url-error" role="alert" className="mt-2 text-sm text-destructive">{error}</p>
      ) : null}
    </form>
  );
}
