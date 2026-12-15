"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/**
 * Cloudflare Turnstile for HUI's public forms. Feature-flagged by NEXT_PUBLIC_TURNSTILE_SITE_KEY:
 * unset means no script, no widget, no token. The server verifies only when TURNSTILE_SECRET_KEY is
 * also set (src/lib/http/turnstile.ts).
 *
 * Loaded with ?render=explicit and rendered in "interaction-only" appearance: most visitors never see
 * it; it only shows a checkbox when Cloudflare wants an interaction.
 */

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileRenderOptions {
  sitekey: string;
  action?: string;
  theme?: "light" | "dark" | "auto";
  appearance?: "always" | "execute" | "interaction-only";
  "response-field"?: boolean;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "timeout-callback"?: () => void;
  "error-callback"?: () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string | undefined;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** Read at call time (not module load) so tests can stub it; Next inlines it at build either way. */
export function turnstileSiteKey(): string {
  return process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";
}

let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing")));
    script.onerror = () => {
      scriptPromise = null; // let a later retry try again
      script.remove();
      reject(new Error("turnstile script failed to load"));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

function TurnstileWidget({
  siteKey,
  action,
  widgetId,
  onToken,
  onError,
}: {
  siteKey: string;
  action: string;
  widgetId: React.RefObject<string | null>;
  onToken: (token: string | null) => void;
  onError: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onToken, onError });
  useEffect(() => {
    handlers.current = { onToken, onError };
  });

  useEffect(() => {
    let cancelled = false;
    let id: string | undefined;
    loadTurnstile()
      .then((ts) => {
        if (cancelled || !container.current) return;
        id = ts.render(container.current, {
          sitekey: siteKey,
          action,
          theme: "dark",
          appearance: "interaction-only",
          "response-field": false,
          callback: (token) => handlers.current.onToken(token),
          // Tokens last 300s; Turnstile refreshes expired ones itself, we just drop the stale copy.
          "expired-callback": () => handlers.current.onToken(null),
          "timeout-callback": () => handlers.current.onToken(null),
          "error-callback": () => handlers.current.onError(),
        });
        widgetId.current = id ?? null;
      })
      .catch(() => {
        if (!cancelled) handlers.current.onError();
      });
    return () => {
      cancelled = true;
      if (id) window.turnstile?.remove(id);
      widgetId.current = null;
    };
  }, [siteKey, action, widgetId]);

  // Empty until Cloudflare renders into it, so the spacing never shows with Turnstile off or unloaded.
  return <div ref={container} data-testid="turnstile-widget" className="[&:has(iframe)]:mt-3" />;
}

export interface TurnstileState {
  /** True when a site key is configured and the form must send a token. */
  enabled: boolean;
  /** Current single-use token, or null until Cloudflare issues one (or after it expired / was used). */
  token: string | null;
  /** The widget could not load or Cloudflare reported an error; call reset() to try again. */
  error: boolean;
  /** Get a fresh token: call after every submit, since a token can only be verified once. */
  reset: () => void;
  /** Element to render inside the form; null when Turnstile is off. */
  widget: ReactNode;
}

export function useTurnstile(action: string): TurnstileState {
  const siteKey = turnstileSiteKey();
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState(false);
  // Bumping the key remounts the widget, which is the most reliable reset after a load failure.
  const [generation, setGeneration] = useState(0);
  const widgetId = useRef<string | null>(null);

  const onToken = useCallback((t: string | null) => {
    setToken(t);
    if (t) setError(false);
  }, []);
  const onError = useCallback(() => {
    setToken(null);
    setError(true);
  }, []);
  const reset = useCallback(() => {
    setToken(null);
    setError(false);
    if (widgetId.current && window.turnstile) window.turnstile.reset(widgetId.current);
    else setGeneration((g) => g + 1);
  }, []);

  const widget = siteKey ? (
    <TurnstileWidget key={generation} siteKey={siteKey} action={action} widgetId={widgetId} onToken={onToken} onError={onError} />
  ) : null;
  return { enabled: Boolean(siteKey), token, error, reset, widget };
}
