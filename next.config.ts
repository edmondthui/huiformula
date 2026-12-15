import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

/**
 * Static Content-Security-Policy, applied to every route.
 *
 * Tradeoff: script-src allows 'unsafe-inline' instead of per-request nonces. Nonces force every page
 * to render dynamically, which would undo cacheComponents / partial prerendering; Next's inline
 * bootstrap scripts need 'unsafe-inline' without them. So this CSP does not stop inline-script XSS
 * on its own (React escaping does that); it still blocks foreign script origins, plugins, framing,
 * <base> hijacking and form posts to unknown origins. 'unsafe-eval' is dev-only (React debugging).
 *
 * External origins the browser actually needs:
 * - connect-src https://api.trigger.dev: @trigger.dev/react-hooks realtime run updates (audit progress).
 * - https://challenges.cloudflare.com in script-src, frame-src and connect-src: Cloudflare Turnstile
 *   (bot check on the free audit and waitlist forms) loads its script, renders its challenge in an
 *   iframe and calls home from there. Harmless while Turnstile is unconfigured: nothing loads it.
 * - form-action Stripe Checkout/Billing portal and Google sign-in: form-action also governs redirects
 *   after a form POST, and server actions redirect to Stripe. With JS loaded Next follows those
 *   redirects via location assignment (not governed by form-action); these entries cover a form
 *   submitted before hydration. The WordPress connect action redirects to the customer's own
 *   https site, which can't be listed: a pre-hydration submit of that one form would be blocked.
 * - Images and fonts are self-hosted (next/image local files, next/font), plus data:/blob:.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""} https://challenges.cloudflare.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://api.trigger.dev https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://checkout.stripe.com https://billing.stripe.com https://accounts.google.com",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=(), hid=(), midi=(), magnetometer=(), gyroscope=(), accelerometer=(), display-capture=(), browsing-topics=()",
  },
];

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
