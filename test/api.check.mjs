/**
 * API layer checks: routing, validation, the demo toggle, error shape, and the
 * edge-cache path (which demo mode skips, so it needs a fake cache to exercise
 * the clone-and-store logic that only runs live).
 */

import { handleApi } from '../src/lib/api.js';
import { createMockFetch } from '../src/lib/mock-rpc.js';

const ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
let fails = 0;

const check = (label, condition, extra) => {
  if (!condition) fails++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${condition || extra === undefined ? '' : `\n  ${extra}`}`);
};

const call = async (path, env = {}, options = {}) => {
  const response = await handleApi(new URL(`https://monitor.example${path}`), env, options);
  const body = await response.json().catch(() => null);
  return { status: response.status, body, headers: response.headers };
};

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(request) {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(request.url, response);
    },
  };
}

/* ---------------------------------------------------------------- routing */

const health = await call('/api/health');
check('health 200', health.status === 200);
check('health ok', health.body?.ok === true);
check('health lists chains', Array.isArray(health.body?.chains) && health.body.chains.includes('ethereum'));

const chains = await call('/api/chains');
check('chains 200', chains.status === 200);
check('chains carry explorer urls', chains.body.chains.every((chain) => chain.explorer?.startsWith('https://')));
check('chains carry presets', chains.body.chains.every((chain) => Array.isArray(chain.presets) && chain.presets.length > 0));
check('chains do not leak rpc urls', JSON.stringify(chains.body).includes('http') &&
  !chains.body.chains.some((chain) => 'rpc' in chain || 'rpcFallbacks' in chain));

const endpoints = await call('/api/endpoints?chain=ethereum');
check('endpoints route 200', endpoints.status === 200);
check('endpoints lists RPC urls', Array.isArray(endpoints.body.endpoints) && endpoints.body.endpoints.length > 0);
check('endpoints are https', endpoints.body.endpoints.every((entry) => entry.startsWith('https://')));
check('endpoints include fallbacks', endpoints.body.endpoints.length >= 2);

const badEndpoints = await call('/api/endpoints?chain=klingon');
check('endpoints rejects unknown chains', badEndpoints.status === 400);

// A server-side override is usually an API-keyed provider URL. This response is
// served to a browser, so handing it out would publish the key.
const keyed = await call('/api/endpoints?chain=ethereum', {
  RPC_ETHEREUM: 'https://eth-mainnet.g.alchemy.com/v2/SUPERSECRET',
  RPC_URL: 'https://rpc.example/v3/ALSO_SECRET',
});
check(
  'endpoints never expose the configured RPC override',
  !JSON.stringify(keyed.body).includes('SUPERSECRET') && !JSON.stringify(keyed.body).includes('ALSO_SECRET'),
  JSON.stringify(keyed.body),
);
check('endpoints says the override was withheld', keyed.body.overrideIncluded === false);
check(
  'endpoints still returns the public hosts when an override is set',
  keyed.body.endpoints.length >= 2 && keyed.body.endpoints.every((entry) => entry.startsWith('https://')),
  JSON.stringify(keyed.body.endpoints),
);

const extra = await call('/api/endpoints?chain=ethereum', {
  DIRECT_ENDPOINTS: 'https://my-public-node.example/rpc, https://user:pass@leaky.example, not-a-url',
});
check(
  'DIRECT_ENDPOINTS adds explicit public hosts',
  extra.body.endpoints.includes('https://my-public-node.example/rpc'),
  JSON.stringify(extra.body.endpoints),
);
check(
  'DIRECT_ENDPOINTS drops URLs with embedded credentials',
  !extra.body.endpoints.some((entry) => entry.includes('leaky.example')),
  JSON.stringify(extra.body.endpoints),
);
check(
  'DIRECT_ENDPOINTS drops anything that is not a URL',
  !extra.body.endpoints.some((entry) => entry === 'not-a-url'),
  JSON.stringify(extra.body.endpoints),
);
check(
  'endpoints de-duplicates across configured and built-in hosts',
  new Set(extra.body.endpoints).size === extra.body.endpoints.length,
);

const missing = await call('/api/scan?chain=ethereum&demo=1');
check(
  'scan defaults to the chain preset when address is omitted',
  missing.status === 200 &&
    missing.body.scan.address === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  JSON.stringify(missing.body?.error ?? missing.body?.scan?.address),
);

const bad = await call('/api/scan?chain=ethereum&address=0x1234');
check('short address rejected', bad.status === 400 && /valid/.test(bad.body?.error || ''), JSON.stringify(bad.body));

const noChain = await call('/api/scan?chain=klingon&address=' + ADDRESS);
check('unknown chain rejected', noChain.status === 400);

const badWatch = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&watch=nope`);
check('bad watch address rejected', badWatch.status === 400);

const notFound = await call('/api/nothing-here');
check('unknown api path 404', notFound.status === 404);

/* ---------------------------------------------------------------- demo mode */

const liveNoCache = await call(`/api/scan?chain=ethereum&address=${ADDRESS}`, {}, {
  httpFetch: createMockFetch('standard'),
});
check('no DEMO env means live mode', liveNoCache.body?.demo === false, JSON.stringify(liveNoCache.body?.error));
check('live mode is not labelled as a scan fixture', liveNoCache.body?.scan?.demo === false);

const demoOn = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1`);
check('?demo=1 enables fixtures', demoOn.status === 200 && demoOn.body.demo === true);
check('demo scan decodes token', demoOn.body.scan.token.name === 'Demo USD Coin');
check('demo scan is labelled', demoOn.body.scan.demo === true);

const demoEnv = await call(`/api/scan?chain=ethereum&address=${ADDRESS}`, { DEMO: '1' });
check('DEMO env enables fixtures', demoEnv.body?.demo === true);

const scenario = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1&scenario=eoa`);
check('scenario reaches the fixtures', scenario.body.scan.admin.kind === 'eoa');

const bogusScenario = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1&scenario=bogus`);
check('unknown scenario falls back to standard', bogusScenario.body.scenario === 'standard');

/* ---------------------------------------------------------------- clamping */

const clamped = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1&lookback=5`);
check('lookback is clamped to the minimum', clamped.body.scan.events.range.blocks === 1000,
  String(clamped.body.scan.events.range.blocks));

/* ---------------------------------------------------------------- live + cache */

const cache = fakeCache();
let fetches = 0;
const countingFetch = (...args) => {
  fetches++;
  return createMockFetch('standard')(...args);
};

const live = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&lookback=5000`, {}, {
  httpFetch: countingFetch,
  cache,
});
check('live scan succeeds via injected fetch', live.status === 200 && live.body.demo === false,
  JSON.stringify(live.body?.detail));
check('live scan reports the injected rpc endpoint', live.body.scan.rpcEndpoint.includes('cloudflare-eth.com'));
check('cache received one entry', cache.store.size === 1, `size=${cache.store.size}`);

const fetchesAfterFirst = fetches;
const cached = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&lookback=5000`, {}, {
  httpFetch: countingFetch,
  cache,
});
check('cache hit returns a usable body', cached.status === 200 && cached.body.scan.token.symbol === 'dUSDC');
check('cache hit skips the network', fetches === fetchesAfterFirst, `fetches ${fetchesAfterFirst} -> ${fetches}`);

const noCacheForDemo = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1`, {}, { cache });
check('demo scans are never cached', cache.store.size === 1, `size=${cache.store.size}`);

/* ---------------------------------------------------------------- monitor routes */

const monState = await call('/api/monitor/state', { WATCHLIST: `ethereum:${ADDRESS}` });
check('monitor state 200', monState.status === 200);
check('monitor state reports a backend', ['memory', 'kv'].includes(monState.body?.stateBackend));
check(
  'memory backend is called out as non-durable',
  monState.body.stateBackend !== 'memory' || typeof monState.body.note === 'string',
);

const noToken = await call('/api/monitor/run', {}, { method: 'POST' });
check('run without MONITOR_TOKEN configured is refused', noToken.status === 403, String(noToken.status));

const badToken = await call(
  '/api/monitor/run',
  { MONITOR_TOKEN: 'secret', WATCHLIST: `ethereum:${ADDRESS}` },
  { method: 'POST', headers: { 'x-monitor-token': 'wrong' } },
);
check('run with a wrong token is 401', badToken.status === 401, String(badToken.status));

const goodRun = await call(
  '/api/monitor/run',
  { MONITOR_TOKEN: 'secret', WATCHLIST: `ethereum:${ADDRESS}`, DEMO: '1' },
  { method: 'POST', headers: { 'x-monitor-token': 'secret' } },
);
check('authorised run executes', goodRun.status === 200 && goodRun.body.watched === 1, JSON.stringify(goodRun.body));
check('run reports its state backend', ['memory', 'kv'].includes(goodRun.body.stateBackend));
check('no webhook configured means nothing was sent', goodRun.body.notification.sent === 0);

const getRun = await call(
  '/api/monitor/run',
  { MONITOR_TOKEN: 'secret', WATCHLIST: `ethereum:${ADDRESS}`, DEMO: '1' },
  { method: 'GET', headers: { 'x-monitor-token': 'secret' } },
);
check('GET on the run endpoint is rejected', getRun.status === 405, String(getRun.status));

/* ---------------------------------------------------------------- hardening */

{
  const withHeaders = await call(`/api/scan?chain=ethereum&address=${ADDRESS}&demo=1`);
  check('api responses carry a CSP', /default-src 'none'/.test(withHeaders.headers.get('content-security-policy') || ''));
  check('api responses carry nosniff', withHeaders.headers.get('x-content-type-options') === 'nosniff');
  check('api responses carry a rate limit header', Number(withHeaders.headers.get('x-ratelimit-limit')) > 0);

  // Per-IP gate on the endpoint that fans out to an RPC.
  const env = { DEMO: '1', RATE_LIMIT_SCAN: 2 };
  const ip = '203.0.113.55';
  const path = `/api/scan?chain=ethereum&address=${ADDRESS}&demo=1`;
  const first = await call(path, env, { ip });
  const second = await call(path, env, { ip });
  const third = await call(path, env, { ip });
  check('requests under the limit succeed', first.status === 200 && second.status === 200);
  check('the request over the limit is 429', third.status === 429, String(third.status));
  check('429 explains itself', third.body?.error === 'Rate limit exceeded');
  check('429 tells the client when to retry', Number(third.headers.get('retry-after')) > 0);
  check('429 counts down to zero remaining', third.headers.get('x-ratelimit-remaining') === '0');

  const otherIp = await call(path, env, { ip: '198.51.100.7' });
  check('a different client is unaffected', otherIp.status === 200);
}

/* ---------------------------------------------------------------- failure */

const brokenFetch = async () => {
  throw new Error('ECONNREFUSED');
};
const failed = await call(`/api/scan?chain=ethereum&address=${ADDRESS}`, {}, {
  httpFetch: brokenFetch,
  cache: fakeCache(),
});
check('rpc failure is a 502', failed.status === 502, String(failed.status));
check('rpc failure keeps the error shape', failed.body?.ok === false && failed.body.error === 'Scan failed');
check('rpc failure carries a hint', typeof failed.body?.hint === 'string' && failed.body.hint.length > 10);

console.log(fails ? `\n${fails} failure(s)` : '\nAPI checks ok');
process.exit(fails ? 1 : 0);
