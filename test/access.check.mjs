#!/usr/bin/env node
/**
 * Cloudflare Access verification.
 *
 * Real RS256 signatures, generated in-process: the point of this suite is that a
 * forged or replayed token is refused by the code that runs in production, not
 * by a mock of it. The cert endpoint is stubbed with the public half of a key
 * pair we hold, so "valid signature" and "wrong key" are both testable.
 */

import {
  ACCESS_HEADER,
  accessConfig,
  guardAccess,
  resetAccessCache,
  verifyAccessJwt,
} from '../src/lib/access.js';
import { handleApi } from '../src/lib/api.js';
import worker from '../src/worker.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const TEAM = 'demo-team.cloudflareaccess.com';
const ISSUER = `https://${TEAM}`;
const AUD = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function makeKeyPair(kid = 'key-1') {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' },
  };
}

async function sign(claims, key, headerExtra = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid, ...headerExtra };
  const body = `${enc(header)}.${enc(claims)}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key.privateKey,
    new TextEncoder().encode(body),
  );
  return `${body}.${Buffer.from(signature).toString('base64url')}`;
}

function certFetch(keys, { fail = false, calls = { n: 0 } } = {}) {
  const impl = async (url) => {
    calls.n += 1;
    if (fail) return new Response('nope', { status: 500 });
    if (!String(url).endsWith('/cdn-cgi/access/certs')) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  impl.calls = calls;
  return impl;
}

const now = Date.now();
const baseClaims = {
  iss: ISSUER,
  aud: [AUD],
  exp: Math.floor(now / 1000) + 600,
  iat: Math.floor(now / 1000) - 10,
  nbf: Math.floor(now / 1000) - 10,
  email: 'owner@example.com',
  sub: 'user-123',
  type: 'app',
};

const config = accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });

/* ------------------------------------------------------- configuration */

check('access is off with no env', accessConfig({}) === null);
check(
  'access is off with only a team domain',
  accessConfig({ ACCESS_TEAM_DOMAIN: TEAM }) === null,
);
check(
  'a full https team domain is accepted and normalised',
  accessConfig({ ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, ACCESS_AUD: AUD })?.issuer === ISSUER,
);
check(
  'comma-separated audiences are split',
  accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: `${AUD}, second-aud` })?.audiences.length === 2,
);

/* ------------------------------------------------------------ happy path */

const key = await makeKeyPair('key-1');
const fetchOk = certFetch([key.jwk]);

resetAccessCache();
const good = await sign(baseClaims, key);
const accepted = await verifyAccessJwt(good, config, { fetchImpl: fetchOk });
check('a valid token is accepted', accepted.ok === true, accepted.reason);
check('the verified email is returned', accepted.ok && accepted.email === 'owner@example.com');

resetAccessCache();
const cachedFetch = certFetch([key.jwk]);
await verifyAccessJwt(good, config, { fetchImpl: cachedFetch });
await verifyAccessJwt(good, config, { fetchImpl: cachedFetch });
check('the cert set is cached between requests', cachedFetch.calls.n === 1, `${cachedFetch.calls.n} fetches`);

/* --------------------------------------------------------------- refusals */

resetAccessCache();
const noFetch = certFetch([key.jwk]);
const algNone = `${enc({ alg: 'none', typ: 'JWT' })}.${enc(baseClaims)}.`;
const noneResult = await verifyAccessJwt(algNone, config, { fetchImpl: noFetch });
check('alg=none is refused', noneResult.ok === false);
check('alg=none never fetches certs', noFetch.calls.n === 0);

resetAccessCache();
const hs256 = `${enc({ alg: 'HS256', typ: 'JWT', kid: 'key-1' })}.${enc(baseClaims)}.${Buffer.from('x').toString('base64url')}`;
check('a symmetric algorithm is refused', (await verifyAccessJwt(hs256, config, { fetchImpl: fetchOk })).ok === false);

resetAccessCache();
const expired = await sign({ ...baseClaims, exp: Math.floor(now / 1000) - 120 }, key);
const expiredResult = await verifyAccessJwt(expired, config, { fetchImpl: fetchOk });
check('an expired token is refused', expiredResult.ok === false, expiredResult.reason);
check('the expiry reason is reported', /expired/i.test(expiredResult.reason), expiredResult.reason);

resetAccessCache();
const wrongAud = await sign({ ...baseClaims, aud: ['someone-elses-app'] }, key);
const wrongAudResult = await verifyAccessJwt(wrongAud, config, { fetchImpl: fetchOk });
check('a token for another Access app is refused', wrongAudResult.ok === false);
check('the audience reason is reported', /audience/i.test(wrongAudResult.reason), wrongAudResult.reason);

resetAccessCache();
const wrongIss = await sign({ ...baseClaims, iss: 'https://evil.cloudflareaccess.com' }, key);
check('a token from another team is refused', (await verifyAccessJwt(wrongIss, config, { fetchImpl: fetchOk })).ok === false);

resetAccessCache();
// Same claims, valid signature — but payload swapped after signing.
const [h, , s] = good.split('.');
const tampered = `${h}.${enc({ ...baseClaims, email: 'attacker@example.com' })}.${s}`;
const tamperedResult = await verifyAccessJwt(tampered, config, { fetchImpl: fetchOk });
check('a tampered payload is refused', tamperedResult.ok === false);
check('the signature reason is reported', /signature/i.test(tamperedResult.reason), tamperedResult.reason);

resetAccessCache();
const otherKey = await makeKeyPair('key-1'); // same kid, different key
const forged = await sign(baseClaims, otherKey);
check(
  'a token signed by another key with a colliding kid is refused',
  (await verifyAccessJwt(forged, config, { fetchImpl: certFetch([key.jwk]) })).ok === false,
);

resetAccessCache();
const rotated = await sign(baseClaims, key);
const rotatedResult = await verifyAccessJwt(rotated, config, { fetchImpl: certFetch([{ ...otherKey.jwk, kid: 'key-9' }, key.jwk]) });
check('a rotated kid still verifies against the remaining keys', rotatedResult.ok === true, rotatedResult.reason);

resetAccessCache();
check('garbage is refused', (await verifyAccessJwt('not-a-jwt', config, { fetchImpl: fetchOk })).ok === false);
check('an empty token is refused', (await verifyAccessJwt('', config, { fetchImpl: fetchOk })).ok === false);

resetAccessCache();
const brokenCerts = await verifyAccessJwt(good, config, { fetchImpl: certFetch([key.jwk], { fail: true }) });
check('an unreachable cert endpoint fails closed', brokenCerts.ok === false);
check('the cert failure is explained', /signing keys/i.test(brokenCerts.reason), brokenCerts.reason);

resetAccessCache();
await verifyAccessJwt(good, config, { fetchImpl: certFetch([key.jwk], { fail: true }) });
const afterFailure = certFetch([key.jwk]);
check(
  'a failed cert fetch is not cached',
  (await verifyAccessJwt(good, config, { fetchImpl: afterFailure })).ok === true && afterFailure.calls.n === 1,
);

/* -------------------------------------------------------------- guarding */

const openGuard = await guardAccess(new Request('https://x.test/api/health'), {});
check('an unconfigured deployment is not guarded', openGuard === null);

resetAccessCache();
const state = {};
const denied = await guardAccess(new Request('https://x.test/api/chains'), { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }, { fetchImpl: fetchOk, state });
const deniedBody = await denied.json();
check('a request without a token is refused', denied.status === 401, String(denied.status));
check('the refusal says sign-in is required', deniedBody.error === 'Sign-in required', deniedBody.error);
check('the refusal carries a WWW-Authenticate hint', denied.headers.get('www-authenticate') === 'Cloudflare-Access');
check('the guard records the enforced mode', state.mode === 'enforced');

resetAccessCache();
const allowedState = {};
const allowedRequest = new Request('https://x.test/api/chains', { headers: { [ACCESS_HEADER]: good } });
const allowed = await guardAccess(allowedRequest, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }, { fetchImpl: fetchOk, state: allowedState });
check('a request with a valid token passes', allowed === null);
check('the guard records the signed-in email', allowedState.email === 'owner@example.com');

resetAccessCache();
const errorState = {};
const unreachable = await guardAccess(
  new Request('https://x.test/api/chains', { headers: { [ACCESS_HEADER]: good } }),
  { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD },
  { fetchImpl: certFetch([key.jwk], { fail: true }), state: errorState },
);
check('an unverifiable request is refused with 503', unreachable.status === 503, String(unreachable.status));

/* ------------------------------------------------------------- reporting */

const health = await (await handleApi(new URL('http://x/api/health'), {}, { access: { mode: 'enforced' } })).json();
check('/api/health reports access as enforced', health.access === 'enforced', health.access);
const healthOpen = await (await handleApi(new URL('http://x/api/health'), {}, {})).json();
check('/api/health reports access as off by default', healthOpen.access === 'off', healthOpen.access);

const who = await (
  await handleApi(new URL('http://x/api/whoami'), {}, { access: { mode: 'enforced', email: 'owner@example.com' } })
).json();
check('/api/whoami returns the signed-in email', who.email === 'owner@example.com', who.email);
const whoOpen = await (await handleApi(new URL('http://x/api/whoami'), {}, {})).json();
check('/api/whoami says the dashboard is open when Access is off', whoOpen.access === 'off');
check('/api/whoami explains the open case', /open to anyone/i.test(whoOpen.note || ''), whoOpen.note);

/* ------------------------------------------------------- worker end to end */

const assets = { fetch: async () => new Response('<!doctype html>ok', { headers: { 'content-type': 'text/html' } }) };
const ctx = { waitUntil: () => {} };
const guardedEnv = { ASSETS: assets, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

// The worker resolves the cert endpoint through global fetch, so stubbing the
// global is what exercises the real wiring rather than a copy of it.
const realFetch = globalThis.fetch;

resetAccessCache();
const openWorld = await worker.fetch(new Request('https://x.test/api/chains'), { ASSETS: assets }, ctx);
check('without Access configured the worker is unchanged', openWorld.status === 200, String(openWorld.status));

resetAccessCache();
const blocked = await worker.fetch(new Request('https://x.test/api/chains'), guardedEnv, ctx);
check('the worker refuses /api without a session', blocked.status === 401, String(blocked.status));
check('the refusal still carries security headers', blocked.headers.has('content-security-policy'));
check('the refusal is not cacheable', blocked.headers.get('cache-control') === 'no-store');

resetAccessCache();
globalThis.fetch = certFetch([key.jwk], { fail: true });
const unverifiable = await worker.fetch(
  new Request('https://x.test/api/chains', { headers: { [ACCESS_HEADER]: good } }),
  guardedEnv,
  ctx,
);
check('a session that cannot be verified is refused with 503', unverifiable.status === 503, String(unverifiable.status));

resetAccessCache();
globalThis.fetch = certFetch([key.jwk]);
const signedIn = await worker.fetch(
  new Request('https://x.test/api/whoami', { headers: { [ACCESS_HEADER]: good } }),
  guardedEnv,
  ctx,
);
const signedInBody = await signedIn.json();
globalThis.fetch = realFetch;
check('a verified session reaches the API', signedIn.status === 200, String(signedIn.status));
check('the API reports the signed-in address', signedInBody.email === 'owner@example.com', signedInBody.email);
check('the API reports access as enforced', signedInBody.access === 'enforced', signedInBody.access);

// Static assets are served by the edge and never reach this code, so they must
// not be gated here — the Access application itself is what covers them.
const page = await worker.fetch(new Request('https://x.test/'), { ASSETS: assets }, ctx);
check('static asset requests still fall through to the asset binding', page.status === 200);

console.log('');
if (failures > 0) {
  console.error(`${failures} access check(s) failed`);
  process.exit(1);
}
console.log('Access checks ok');
