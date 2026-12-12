/**
 * Security checks: the header policy, whether the app can actually live inside
 * that policy, and the rate limiter.
 *
 * The interesting failure mode for a CSP is shipping one the app violates — the
 * page loads, looks fine, and half the JavaScript is silently blocked. jsdom
 * does not enforce CSP, so instead of pretending to test enforcement we assert
 * the *policy matches the source*: no inline scripts, no inline handlers, no
 * eval, no third-party origins.
 */

import { readFile } from 'node:fs/promises';
import {
  CSP,
  SECURITY_HEADERS,
  withSecurityHeaders,
} from '../src/lib/security.js';
import { rateLimit, rateLimitHeaders, clientIp } from '../src/lib/ratelimit.js';
import { CHAINS } from '../src/lib/chains.js';

let fails = 0;
const check = (label, condition, extra) => {
  if (!condition) fails++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${condition || extra === undefined ? '' : `\n  ${extra}`}`);
};

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

/* ------------------------------------------------------------ header parity */

const headersFile = await read('../public/_headers');
const declared = new Map();
for (const line of headersFile.split('\n')) {
  const match = line.match(/^\s{2}([A-Za-z-]+):\s*(.+?)\s*$/);
  if (match) declared.set(match[1].toLowerCase(), match[2]);
}

check('_headers declares a CSP', declared.has('content-security-policy'));
check(
  '_headers CSP matches src/lib/security.js exactly',
  declared.get('content-security-policy') === CSP,
  `file:  ${declared.get('content-security-policy')}\n  code:  ${CSP}`,
);

for (const name of ['x-content-type-options', 'referrer-policy', 'permissions-policy']) {
  check(`_headers declares ${name}`, declared.has(name));
}
check(
  '_headers covers every path',
  /^\/\*/m.test(headersFile),
);

for (const directive of ["default-src 'none'", "script-src 'self'", "object-src 'none'", "base-uri 'none'"]) {
  check(`policy contains ${directive}`, CSP.includes(directive));
}
check('script-src has no unsafe-inline', !/script-src[^;]*unsafe-inline/.test(CSP));
check('script-src has no unsafe-eval', !/script-src[^;]*unsafe-eval/.test(CSP));
check(
  'framing is not blocked by default (previews embed this page)',
  !/frame-ancestors/.test(CSP) && !declared.has('x-frame-options'),
  'frame-ancestors/XFO would break iframe previews; documented as a production toggle',
);
{
  // Browser-direct mode needs to reach public RPC hosts, so connect-src carries
  // an explicit allowlist. It must stay an allowlist: no blanket https:.
  const connect = (CSP.match(/connect-src ([^;]+)/) || [, ''])[1];
  const hosts = connect.split(/\s+/).filter((entry) => entry.startsWith('http'));
  check('connect-src allows self', connect.includes("'self'"));
  check('connect-src is not a blanket https:', !/connect-src[^;]*\shttps:(\s|;|$)/.test(CSP));
  check('connect-src hosts are the known RPC endpoints', hosts.length >= 6 && hosts.every((host) => /cloudflare-eth|publicnode|llamarpc|arbitrum\.io|optimism\.io|base\.org|avax\.network/.test(host)), hosts.join(' '));
}

/* ------------------------------------------------- policy/source compatibility */

const html = await read('../public/index.html');
const app = await read('../public/app.js');

const inlineScripts = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>/gi)];
check('no inline <script> blocks (would need unsafe-inline)', inlineScripts.length === 0, `${inlineScripts.length} found`);

const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((match) => match[1]);
check('scripts are same-origin', scripts.every((src) => src.startsWith('/')), scripts.join(', '));
check('app.js is loaded as a module', /type="module"[^>]*src="\/app\.js"/.test(html) || /src="\/app\.js"[^>]*type="module"/.test(html));

const inlineHandlers = [...html.matchAll(/\son[a-z]+\s*=/gi)];
check('no inline event handlers in HTML', inlineHandlers.length === 0, `${inlineHandlers.length} found`);
const jsHandlers = [...app.matchAll(/\.setAttribute\(\s*['"]on/gi)];
check('no on* attributes set from JS', jsHandlers.length === 0);

check('no eval in app.js', !/\beval\s*\(/.test(app));
check('no new Function in app.js', !/new\s+Function\s*\(/.test(app));
check('no document.write in app.js', !/document\.write\s*\(/.test(app));

const externalLinks = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/gi)].map((match) => match[1]);
check('no third-party assets in the page shell', externalLinks.length === 0, externalLinks.join(', '));

// The dashboard builds DOM from chain data, so any field a hostile contract or
// hostile RPC controls must be escaped before it reaches markup. Static rule:
// every line that interpolates such a field must also call esc().
// (Behavioral proof lives in test/ui.check.mjs, which renders a hostile token
// name and asserts no element is created.)
const RISKY = /token\.(name|symbol|currency|version)|finding\.(title|detail|hint)|events\.note/;
const offending = app
  .split('\n')
  .filter((line) => line.includes('${') && RISKY.test(line) && !line.includes('esc('));
check(
  'every interpolation of a chain-controlled string calls esc()',
  offending.length === 0,
  offending.slice(0, 3).map((line) => line.trim()).join('\n  '),
);

/* ------------------------------------------------------------ response headers */

{
  const original = new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  const wrapped = withSecurityHeaders(original);
  check('wrapping preserves the body', (await wrapped.text()) === '{"ok":true}');
  check('wrapping preserves the status', wrapped.status === 200);
  check('wrapping adds the CSP', wrapped.headers.get('content-security-policy') === CSP);
  check('wrapping adds nosniff', wrapped.headers.get('x-content-type-options') === 'nosniff');

  const preset = new Response('x', { headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" } });
  check(
    'an explicit policy from _headers is not overwritten',
    withSecurityHeaders(preset).headers.get('content-security-policy').includes('frame-ancestors'),
  );
}

/* ------------------------------------------------------------ client identity */

{
  const headers = (pairs) => ({ get: (name) => pairs[name.toLowerCase()] ?? null });
  check('cf-connecting-ip wins', clientIp(headers({ 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' })) === '1.2.3.4');
  check('x-forwarded-for is the fallback', clientIp(headers({ 'x-forwarded-for': '5.6.7.8, 10.0.0.1' })) === '5.6.7.8');
  check('no identity returns null', clientIp(headers({})) === null);
  check('missing headers object is safe', clientIp(undefined) === null);
}

/* ------------------------------------------------------------ rate limiting */

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

{
  const env = { RATE_LIMIT_SCAN: 3 };
  const now = 1_700_000_000_000;
  const options = { ip: '203.0.113.7', bucket: 'unit', now, windowSeconds: 60, limit: 3 };

  const first = await rateLimit(env, options);
  check('first request allowed', first.allowed === true && first.remaining === 2);
  await rateLimit(env, options);
  const third = await rateLimit(env, options);
  check('third request still allowed', third.allowed === true && third.remaining === 0);

  const fourth = await rateLimit(env, options);
  check('fourth request blocked', fourth.allowed === false && fourth.remaining === 0);
  check('blocked request reports a reset time', fourth.resetAt > now);
  check('blocked result carries the limit', fourth.limit === 3);

  const nextWindow = await rateLimit(env, { ...options, now: now + 61_000 });
  check('next window resets the counter', nextWindow.allowed === true && nextWindow.remaining === 2);

  const otherIp = await rateLimit(env, { ...options, ip: '198.51.100.9' });
  check('other clients have their own bucket', otherIp.allowed === true && otherIp.remaining === 2);

  const noIp = await rateLimit(env, { ...options, ip: null });
  check('no client identity means no limiting', noIp.allowed === true && noIp.skipped === 'no client identity');

  const counters = fakeKv();
  const withKv = await rateLimit({ ...env, STATE: counters }, { ...options, ip: '203.0.113.8' });
  check('KV backend is used when bound', withKv.backend === 'kv');
  check('KV counter is written', counters.store.size === 1);

  const headers = rateLimitHeaders(fourth);
  check('rate limit headers are strings', headers['x-ratelimit-limit'] === '3' && headers['x-ratelimit-remaining'] === '0');
  check('reset header is a unix timestamp', Number(headers['x-ratelimit-reset']) > 1_700_000_000);

  const failing = {
    RATE_LIMIT_SCAN: 1,
    STATE: {
      async get() {
        throw new Error('kv down');
      },
      async put() {
        throw new Error('kv down');
      },
    },
  };
  const resilient = await rateLimit(failing, { ...options, ip: '203.0.113.9' });
  check('a broken counter degrades open, not closed', resilient.allowed === true && resilient.skipped === 'counter unavailable');
}

/* --------------------------------- every RPC host a browser may be handed */

/**
 * Browser-direct mode fetches <chain>.rpc and its fallbacks from the tab, so a
 * host missing from connect-src fails *silently* — the scan just errors with a
 * generic "could not reach" message. Assert the policy actually covers what
 * /api/endpoints is allowed to return.
 */
function connectSrcCovers(url) {
  const directive = CSP.split(';').map((part) => part.trim()).find((part) => part.startsWith('connect-src'));
  const sources = directive.split(/\s+/).slice(1);
  const target = new URL(url);
  return sources.some((source) => {
    if (source === "'self'") return target.origin === 'http://localhost:8787';
    if (!source.startsWith('https://')) return false;
    const host = source.slice('https://'.length);
    if (host.startsWith('*.')) {
      const suffix = host.slice(1); // ".publicnode.com"
      return target.hostname.endsWith(suffix) && target.hostname.length > suffix.length;
    }
    return target.hostname === host;
  });
}

const rpcHosts = CHAINS.flatMap((chain) => [chain.rpc, ...(chain.rpcFallbacks || [])]);
for (const url of rpcHosts) {
  check(`connect-src allows ${new URL(url).hostname}`, connectSrcCovers(url));
}

check(
  'connect-src does not allow an arbitrary third-party origin',
  !connectSrcCovers('https://evil.example/rpc'),
);
check(
  'connect-src does not use a blanket https: wildcard',
  !CSP.includes('connect-src https:') && !/connect-src[^;]*\shttps:\s/.test(CSP),
);

console.log(fails ? `\n${fails} failure(s)` : '\nsecurity checks ok');
process.exit(fails ? 1 : 0);
