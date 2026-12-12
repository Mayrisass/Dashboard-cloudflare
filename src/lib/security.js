/**
 * Security headers, in one place.
 *
 * Two consumers must agree: the Worker/dev-server (for /api responses) and
 * `public/_headers` (for static assets, which Cloudflare serves straight from
 * the edge and never hands to the Worker). A test asserts the CSP string in the
 * file matches the one here, because a drifted policy is worse than none.
 *
 * What is deliberately NOT here: `frame-ancestors 'none'` and
 * `X-Frame-Options: DENY`. They are the right default for a public deployment,
 * but they also block embedding — including preview panes and dashboards that
 * want this as a widget. They are documented as a one-line addition in
 * docs/operations.md instead of silently breaking an embed.
 *
 * `connect-src` lists the public RPC hosts because browser-direct mode fetches
 * them from the tab (see public/direct.js). Everything else stays closed.
 *
 * `style-src` keeps 'unsafe-inline' because the templates use style attributes;
 * no untrusted data is ever interpolated into a style, and `script-src` stays
 * strict (no 'unsafe-inline', no 'unsafe-eval').
 */

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  // Browser-direct mode calls public RPC endpoints from the tab, so they must
  // be allowed explicitly. Keep this list tight: a custom RPC host used in
  // direct mode has to be added here too.
  "connect-src 'self' https://cloudflare-eth.com https://*.publicnode.com https://*.llamarpc.com https://arb1.arbitrum.io https://mainnet.optimism.io https://mainnet.base.org https://api.avax.network",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "manifest-src 'self'",
  "worker-src 'none'",
].join('; ');

export const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), microphone=(), camera=(), payment=()',
  'cross-origin-opener-policy': 'same-origin',
};

/**
 * Copy a response with the security headers applied.
 * Never mutates the input, so callers can safely pass a cached Response.
 */
export function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
