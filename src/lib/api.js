/**
 * HTTP API shared by the Cloudflare Worker (src/worker.js) and the local dev
 * server (scripts/dev-server.mjs) so local and deployed behaviour cannot drift.
 */

import { CHAINS, chainByKey, publicChain } from './chains.js';
import { scanProxy } from './fiat-token.js';
import { createMockFetch, DEMO_SCENARIOS } from './mock-rpc.js';
import { runMonitor, readMonitorState } from './monitor.js';
import { SECURITY_HEADERS } from './security.js';
import { rateLimit, rateLimitHeaders } from './ratelimit.js';

const MAX_LOOKBACK = 2_000_000;
const MIN_LOOKBACK = 1_000;
const CACHE_TTL_SECONDS = 30;

const BASE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  ...SECURITY_HEADERS,
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

function falsey(value) {
  if (value === undefined || value === null) return false;
  return ['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

function truthy(value) {
  if (value === undefined || value === null) return false;
  const text = String(value).toLowerCase();
  return text === '1' || text === 'true' || text === 'yes' || text === 'on';
}

/**
 * True for an https URL with no embedded credentials. Browser-direct mode runs
 * in the visitor's tab, so anything it is handed is public by definition.
 */
function isPublicUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function validAddress(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Env var name for a per-chain RPC override, e.g. RPC_ETHEREUM. */
function rpcOverride(env, chain) {
  return env[`RPC_${chain.key.toUpperCase()}`] || env.RPC_URL || null;
}

export function demoEnabled(url, env) {
  return truthy(env.DEMO) || truthy(env.DEMO_MODE) || truthy(url.searchParams.get('demo'));
}

/**
 * @param {URL} url
 * @param {object} env           worker env / process.env shaped object
 * @param {object} options       { cache, cacheKeySuffix, httpFetch }
 * @returns {Promise<Response>}
 */
export async function handleApi(url, env = {}, options = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/api/health') {
    return json({
      ok: true,
      service: 'fiat-token-proxy-monitor',
      demoMode: truthy(env.DEMO) || truthy(env.DEMO_MODE),
      demoAvailable: true,
      demoScenarios: DEMO_SCENARIOS,
      chains: CHAINS.map((chain) => chain.key),
      // 'off' means no Access policy is configured; 'enforced' means every
      // /api call had to carry a valid Cf-Access-Jwt-Assertion.
      access: options.access?.mode === 'enforced' ? 'enforced' : 'off',
      now: new Date().toISOString(),
    });
  }

  if (path === '/api/whoami') {
    const mode = options.access?.mode === 'enforced' ? 'enforced' : 'off';
    return json({
      ok: true,
      access: mode,
      email: options.access?.email ?? null,
      sub: options.access?.sub ?? null,
      note:
        mode === 'off'
          ? 'No Cloudflare Access policy is configured, so the dashboard is open to anyone with the URL.'
          : 'This request carried a valid Cloudflare Access session.',
    });
  }

  if (path === '/api/chains') {
    return json({
      ok: true,
      demoAvailable: true,
      demoScenarios: DEMO_SCENARIOS,
      chains: CHAINS.map(publicChain),
    });
  }

  if (path === '/api/monitor/state') {
    const state = await readMonitorState(env);
    return json({
      ok: true,
      ...state,
      note:
        state.stateBackend === 'memory'
          ? 'No STATE KV binding: snapshots live in this isolate only, so cron runs cannot compare across invocations.'
          : undefined,
    });
  }

  if (path === '/api/monitor/run') {
    if (options.method && options.method !== 'POST') {
      return json({ ok: false, error: 'Use POST' }, 405);
    }

    const expected = env.MONITOR_TOKEN || '';
    if (!expected) {
      return json(
        {
          ok: false,
          error: 'MONITOR_TOKEN is not configured',
          hint: 'Set it with `wrangler secret put MONITOR_TOKEN`, or let the cron trigger run the monitor.',
        },
        403,
      );
    }

    const headers = options.headers;
    const supplied =
      (headers && typeof headers.get === 'function' ? headers.get('x-monitor-token') : null) ||
      (headers && headers['x-monitor-token']) ||
      '';
    if (supplied !== expected) {
      return json({ ok: false, error: 'Bad or missing x-monitor-token' }, 401);
    }

    const gate = await rateLimit(env, {
      ip: options.ip,
      bucket: 'monitor',
      limit: env.RATE_LIMIT_MONITOR || 10,
    });
    if (!gate.allowed) {
      return json(
        { ok: false, error: 'Rate limit exceeded' },
        429,
        {
          ...rateLimitHeaders(gate),
          'retry-after': String(Math.max(1, Math.ceil((gate.resetAt - Date.now()) / 1000))),
        },
      );
    }

    const result = await runMonitor(env, {
      notify: !falsey(url.searchParams.get('dry')),
      fetchImpl: options.httpFetch,
    });
    return json(result, 200, rateLimitHeaders(gate));
  }

  // RPC endpoints for browser-direct mode. Kept out of /api/chains so that
  // response stays a pure description of the UI's options.
  if (path === '/api/endpoints') {
    const chainKey = url.searchParams.get('chain') || 'ethereum';
    const chain = chainByKey(chainKey);
    if (!chain) return json({ ok: false, error: `Unknown chain "${chainKey}"` }, 400);

    // Deliberately NOT included: RPC_<CHAIN> / RPC_URL. Those hold whatever the
    // operator configured — usually an API-keyed provider — and this response is
    // served to a browser. Handing it out would publish the key and bill the
    // visitor's scans to it. Extra public hosts go in DIRECT_ENDPOINTS instead.
    const extra = String(env.DIRECT_ENDPOINTS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      // No credentials in the URL: https://user:key@host leaks just as badly.
      .filter((value) => isPublicUrl(value));

    const endpoints = [...new Set([chain.rpc, ...chain.rpcFallbacks, ...extra].filter(Boolean))];

    return json({
      ok: true,
      chain: chain.key,
      chainId: chain.chainId,
      endpoints,
      // Naming the exclusion keeps a surprising empty list from looking like a bug.
      overrideIncluded: false,
      note: 'Used by browser-direct mode. Public endpoints must send permissive CORS headers. Any extra host must also be added to connect-src in src/lib/security.js and public/_headers.',
    });
  }

  if (path === '/api/scan') {
    const chainKey = url.searchParams.get('chain') || 'ethereum';
    const chain = chainByKey(chainKey);
    if (!chain) {
      return json({ ok: false, error: `Unknown chain "${chainKey}"` }, 400);
    }

    // This endpoint fans out to a public RPC; limit per client before doing work.
    const gate = await rateLimit(env, {
      ip: options.ip,
      bucket: 'scan',
      limit: env.RATE_LIMIT_SCAN || 30,
    });
    if (!gate.allowed) {
      return json(
        {
          ok: false,
          error: 'Rate limit exceeded',
          limit: gate.limit,
          windowSeconds: 60,
          retryAt: new Date(gate.resetAt).toISOString(),
          hint: 'Set RATE_LIMIT_SCAN to change the limit, or front the Worker with Cloudflare rate limiting rules.',
        },
        429,
        {
          ...rateLimitHeaders(gate),
          'retry-after': String(Math.max(1, Math.ceil((gate.resetAt - Date.now()) / 1000))),
        },
      );
    }

    const address = url.searchParams.get('address') || chain.presets[0]?.address;
    if (!validAddress(address)) {
      return json({ ok: false, error: 'A valid 0x-prefixed address is required' }, 400);
    }

    const watchAddress = url.searchParams.get('watch');
    if (watchAddress && !validAddress(watchAddress)) {
      return json({ ok: false, error: 'watch must be a valid address' }, 400);
    }

    const demo = demoEnabled(url, env);
    const scenarioParam = url.searchParams.get('scenario');
    const scenario = DEMO_SCENARIOS.includes(scenarioParam) ? scenarioParam : 'standard';
    const lookbackBlocks = clampInt(url.searchParams.get('lookback'), 200_000, MIN_LOOKBACK, MAX_LOOKBACK);

    const cache = options.cache || null;
    const cacheKey = cache
      ? new Request(`https://cache.internal/scan?chain=${chain.key}&address=${address.toLowerCase()}&watch=${(watchAddress || '').toLowerCase()}&lookback=${lookbackBlocks}${demo ? `&demo=1&scenario=${scenario}` : ''}`)
      : null;

    if (cache && !demo) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }

    try {
      const scan = await scanProxy(chain, address, {
        demo,
        watchAddress: watchAddress || undefined,
        lookbackBlocks,
        rpcUrl: demo ? undefined : rpcOverride(env, chain) || chain.rpc,
        fetchImpl: demo ? createMockFetch(scenario) : options.httpFetch || fetch,
      });

      const response = json(
        {
          ok: true,
          scan,
          demo,
          scenario: demo ? scenario : undefined,
          available_chain: publicChain(chain),
        },
        200,
        rateLimitHeaders(gate),
      );

      if (cache && !demo) {
        // Cache a clone; the body of the original is returned to this caller.
        const cached = new Response(response.clone().body, response);
        cached.headers.set('cache-control', `public, max-age=${CACHE_TTL_SECONDS}`);
        const put = cache.put(cacheKey, cached);
        if (options.waitUntil) options.waitUntil(put.catch(() => {}));
        else await put.catch(() => {});
      }

      return response;
    } catch (error) {
      return json(
        {
          ok: false,
          error: 'Scan failed',
          detail: error.message,
          hint: demo
            ? 'Demo fixtures only answer the methods the scanner uses.'
            : `Check that ${rpcOverride(env, chain) || chain.rpc} answers eth_* calls, or set DEMO=1.`,
        },
        502,
        rateLimitHeaders(gate),
      );
    }
  }

  return json({ ok: false, error: 'Not found' }, 404);
}
