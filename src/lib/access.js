/**
 * Cloudflare Access verification (Zero Trust).
 *
 * Cloudflare Access sits in front of the hostname and refuses requests that do
 * not carry a signed session. That alone is enough for the HTML, because the
 * edge answers before the Worker runs. It is *not* enough for /api/*: a Worker
 * is also reachable through its workers.dev hostname, a custom domain, a
 * service binding or a mis-scoped Access application, and any of those paths
 * skips the policy. So the Worker verifies the Access JWT itself.
 *
 * Design notes:
 *   - Off unless BOTH `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set. A project
 *     that has not configured Access must keep working exactly as before.
 *   - RS256 only. `alg: none` and HS* are rejected before any key is touched,
 *     because "trust the header" is how JWT verifiers get owned.
 *   - The JWKS is cached in module scope with a short TTL and a single in-flight
 *     request, so a burst of scans cannot turn into a burst of cert fetches.
 *   - Verification returns a reason, never throws: the caller decides the HTTP
 *     shape, and a broken verifier must fail closed, not explode.
 */

const CERTS_PATH = '/cdn-cgi/access/certs';
const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

/** issuer -> { at: number, keys: Promise<Map<string, CryptoKey>> } */
const jwksCache = new Map();

function base64UrlToBytes(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(segment) {
  // TextDecoder is not optional here: atob() hands back latin-1, and JSON with a
  // non-ASCII claim would come out mangled.
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

/**
 * Read and normalise the Access configuration from the environment.
 * @returns {{ issuer: string, audiences: string[] } | null} null when disabled
 */
export function accessConfig(env = {}) {
  const team = String(env.ACCESS_TEAM_DOMAIN || '').trim();
  const aud = String(env.ACCESS_AUD || '').trim();
  if (!team || !aud) return null;

  const issuer = (team.startsWith('http') ? team : `https://${team}`).replace(/\/+$/, '');
  const audiences = aud
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (audiences.length === 0) return null;
  return { issuer, audiences };
}

async function fetchJwks(issuer, fetchImpl) {
  const cached = jwksCache.get(issuer);
  if (cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.keys;

  const keys = (async () => {
    const response = await fetchImpl(`${issuer}${CERTS_PATH}`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`cert fetch failed: HTTP ${response.status}`);
    const body = await response.json();
    const list = Array.isArray(body.keys) ? body.keys : [];

    const byKid = new Map();
    for (const jwk of list) {
      if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) continue;
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      byKid.set(jwk.kid || '', key);
    }
    if (byKid.size === 0) throw new Error('cert fetch returned no usable RSA keys');
    return byKid;
  })();

  jwksCache.set(issuer, { at: Date.now(), keys });
  // A failed fetch must not poison the cache for the whole TTL.
  keys.catch(() => jwksCache.delete(issuer));
  return keys;
}

/** Test seam: forget cached keys. */
export function resetAccessCache() {
  jwksCache.clear();
}

/**
 * Verify a Cloudflare Access JWT.
 *
 * @param {string} token           raw value of the Cf-Access-Jwt-Assertion header
 * @param {{ issuer: string, audiences: string[] }} config
 * @param {{ fetchImpl?: Function, now?: number }} [options]
 * @returns {Promise<{ ok: true, email: string|null, sub: string|null, payload: object }
 *                 | { ok: false, reason: string }>}
 */
export async function verifyAccessJwt(token, config, options = {}) {
  if (!config) return { ok: false, reason: 'Access is not configured' };
  if (!token || typeof token !== 'string') return { ok: false, reason: 'Missing Cf-Access-Jwt-Assertion' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'Token is not a three-part JWT' };
  const [headerPart, payloadPart, signaturePart] = parts;

  let header;
  let payload;
  try {
    header = decodeJson(headerPart);
    payload = decodeJson(payloadPart);
  } catch {
    return { ok: false, reason: 'Token is not valid base64url JSON' };
  }

  if (!header || header.alg !== 'RS256') {
    return { ok: false, reason: `Unsupported algorithm ${header?.alg ?? 'missing'}` };
  }

  const now = options.now ?? Date.now();
  const nowSeconds = Math.floor(now / 1000);

  if (typeof payload.exp !== 'number') return { ok: false, reason: 'Token has no exp' };
  if (payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) return { ok: false, reason: 'Token is expired' };
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds) {
    return { ok: false, reason: 'Token is not valid yet' };
  }
  if (payload.iss !== config.issuer) {
    return { ok: false, reason: `Issuer ${payload.iss ?? 'missing'} is not ${config.issuer}` };
  }

  const tokenAudiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!tokenAudiences.some((aud) => config.audiences.includes(aud))) {
    return { ok: false, reason: 'Token audience does not match ACCESS_AUD' };
  }

  const fetchImpl = options.fetchImpl || fetch;
  let keys;
  try {
    keys = await fetchJwks(config.issuer, fetchImpl);
  } catch (error) {
    // Fail closed: if the certs cannot be read we cannot tell a real token from
    // a forged one, and Access at the edge already decided the HTML may load.
    return { ok: false, reason: `Could not load Access signing keys (${error.message})` };
  }

  // Prefer the key the header names; fall back to trying every key so a rotated
  // kid (or a header without one) does not lock everyone out.
  const candidates = header.kid && keys.has(header.kid) ? [keys.get(header.kid)] : [...keys.values()];

  let signature;
  try {
    signature = base64UrlToBytes(signaturePart);
  } catch {
    return { ok: false, reason: 'Signature is not valid base64url' };
  }

  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  for (const key of candidates) {
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
    if (valid) {
      return {
        ok: true,
        email: typeof payload.email === 'string' ? payload.email : null,
        sub: typeof payload.sub === 'string' ? payload.sub : null,
        payload,
      };
    }
  }

  return { ok: false, reason: 'Signature does not verify against the Access certs' };
}

/** Header Cloudflare Access sets on authenticated requests. */
export const ACCESS_HEADER = 'cf-access-jwt-assertion';

const SIGN_IN_BODY = {
  ok: false,
  error: 'Sign-in required',
  hint: 'This dashboard is behind Cloudflare Access. Open it at its public hostname and sign in with the address the policy allows.',
};

/**
 * Guard an /api request. Returns a Response when the request must be refused,
 * or null when it may proceed.
 *
 * @param {Request} request
 * @param {object} env
 * @param {{ fetchImpl?: Function, now?: number }} [options]
 */
export async function guardAccess(request, env = {}, options = {}) {
  // `options.state` is filled in so the caller does not have to verify twice:
  // /api/health and /api/whoami need to know how the request got in.
  const state = options.state || {};
  const config = accessConfig(env);
  if (!config) {
    state.mode = 'off';
    state.email = null;
    return null;
  }

  state.mode = 'enforced';
  const result = await verifyAccessJwt(request.headers.get(ACCESS_HEADER), config, options);
  if (result.ok) {
    state.email = result.email;
    state.sub = result.sub;
    return null;
  }

  state.email = null;
  state.reason = result.reason;

  // 401 for "who are you" (signing in fixes it), 503 for "we cannot check you"
  // (ACCESS_TEAM_DOMAIN / ACCESS_AUD are wrong, and no sign-in can help).
  const cannotCheck = /Could not load/.test(result.reason);
  return new Response(
    JSON.stringify({ ...SIGN_IN_BODY, detail: result.reason }, null, 2),
    {
      status: cannotCheck ? 503 : 401,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'www-authenticate': 'Cloudflare-Access',
      },
    },
  );
}
