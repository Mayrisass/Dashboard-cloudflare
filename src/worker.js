/**
 * Cloudflare Worker entry point.
 *
 * Static dashboard lives in ./public and is served through the ASSETS binding;
 * everything under /api is handled here. No secrets are needed — the Worker only
 * talks to public RPC endpoints, and the browser never sees an RPC URL it could
 * be tricked into calling.
 */

import { handleApi } from './lib/api.js';
import { runMonitor } from './lib/monitor.js';
import { withSecurityHeaders } from './lib/security.js';
import { clientIp } from './lib/ratelimit.js';
import { guardAccess } from './lib/access.js';

export default {
  /**
   * @param {Request} request
   * @param {{ ASSETS: { fetch: (req: Request) => Promise<Response> }, DEMO?: string, RPC_ETHEREUM?: string,
   *           ACCESS_TEAM_DOMAIN?: string, ACCESS_AUD?: string }} env
   * @param {{ waitUntil: (p: Promise<any>) => void }} ctx
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-max-age': '86400',
        },
      });
    }

    if (url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'content-type': 'application/json', allow: 'GET, HEAD' },
        });
      }

      // Cloudflare Access, when configured, must hold for /api/* too: the edge
      // policy covers the dashboard's hostname, but a Worker is also reachable
      // through workers.dev, a custom domain or a service binding.
      const access = {};
      const denied = await guardAccess(request, env, { state: access });
      if (denied) return withSecurityHeaders(denied);

      const response = await handleApi(url, env, {
        cache: typeof caches !== 'undefined' && caches.default ? caches.default : null,
        waitUntil: ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null,
        method: request.method,
        headers: request.headers,
        ip: clientIp(request.headers),
        access,
      });

      const withCors = new Response(response.body, response);
      withCors.headers.set('access-control-allow-origin', '*');
      return withSecurityHeaders(withCors);
    }

    // Static assets. `run_worker_first` is enabled so /api/* is never shadowed by
    // a file, which means we must forward everything else to the asset binding.
    if (env && env.ASSETS) {
      // Edge-served assets get their headers from public/_headers; applying them
      // here as well covers the paths that do reach the Worker (SPA fallback).
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    }
    return new Response('Dashboard assets are not bound. Did you run `wrangler deploy`?', {
      status: 500,
      headers: { 'content-type': 'text/plain' },
    });
  },

  /**
   * Cron entry point (see [triggers] in wrangler.toml).
   * Compares each watched proxy against its stored snapshot and alerts on
   * changes. Never throws into the runtime: a failed run must be readable in
   * the logs, not a silent alarm gap.
   */
  async scheduled(controller, env, ctx) {
    try {
      const result = await runMonitor(env, { notify: true });
      console.log(
        JSON.stringify({
          event: 'monitor.run',
          cron: controller?.cron ?? null,
          stateBackend: result.stateBackend,
          watched: result.watched,
          alerts: result.alerts.length,
          severities: result.alerts.map((alert) => alert.severity),
          notification: result.notification,
          durationMs: result.durationMs,
        }),
      );
      return result;
    } catch (error) {
      console.error('monitor.run failed', error?.stack || error?.message || String(error));
      return { ok: false, error: error?.message || String(error) };
    }
  },
};
