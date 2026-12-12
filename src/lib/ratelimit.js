/**
 * Best-effort rate limiting for the expensive endpoint.
 *
 * `/api/scan` fans out to a public RPC, so anyone who finds the Worker URL can
 * spend someone else's quota. A fixed window per client IP is enough to stop
 * casual abuse and accidental loops.
 *
 * Honest limits of this design, which the docs repeat:
 *   - KV is eventually consistent, so counters are approximate; two isolates in
 *     different locations can each let a request through.
 *   - Without an IP (no cf-connecting-ip) limiting is skipped rather than
 *     lumping every anonymous caller into one bucket — a shared bucket would
 *     let one client lock everyone out.
 * For hard guarantees, put Cloudflare's own Rate Limiting rules in front.
 */

const memory = new Map();

function openStore(env) {
  const kv = env?.STATE_COUNTERS || env?.STATE;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    return {
      kind: 'kv',
      async get(key) {
        return kv.get(key);
      },
      async put(key, value, options) {
        return kv.put(key, value, options);
      },
    };
  }
  return {
    kind: 'memory',
    async get(key) {
      const entry = memory.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        memory.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, options) {
      const ttl = (options?.expirationTtl ?? 120) * 1000;
      memory.set(key, { value, expiresAt: Date.now() + ttl });
      // Opportunistic prune so a long-lived isolate cannot grow unbounded.
      if (memory.size > 5000) {
        const now = Date.now();
        for (const [key2, entry] of memory) if (entry.expiresAt <= now) memory.delete(key2);
      }
    },
  };
}

/** Cloudflare sets cf-connecting-ip; fall back to the first XFF hop. */
export function clientIp(headers) {
  if (!headers) return null;
  const read = (name) =>
    (typeof headers.get === 'function' ? headers.get(name) : headers[name]) || '';
  const cf = read('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = read('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return read('x-real-ip').trim() || null;
}

/**
 * @returns {Promise<{allowed: boolean, limit: number, remaining: number,
 *   resetAt: number, backend: string, skipped?: string}>}
 */
export async function rateLimit(env, options = {}) {
  const limit = Number(options.limit ?? env?.RATE_LIMIT_SCAN ?? 30);
  const windowSeconds = Number(options.windowSeconds ?? 60);
  const ip = options.ip || null;
  const now = options.now ?? Date.now();
  const bucket = options.bucket || 'scan';

  const resetAt = (Math.floor(now / (windowSeconds * 1000)) + 1) * windowSeconds * 1000;

  if (!ip) {
    return { allowed: true, limit, remaining: limit, resetAt, backend: 'none', skipped: 'no client identity' };
  }

  const store = openStore(env);
  const windowIndex = Math.floor(now / (windowSeconds * 1000));
  const key = `rl:${bucket}:${ip}:${windowIndex}`;

  let current = 0;
  try {
    current = Number(await store.get(key)) || 0;
  } catch {
    // A failing counter must not take the endpoint down.
    return { allowed: true, limit, remaining: limit, resetAt, backend: store.kind, skipped: 'counter unavailable' };
  }

  if (current >= limit) {
    return { allowed: false, limit, remaining: 0, resetAt, backend: store.kind };
  }

  try {
    await store.put(key, String(current + 1), { expirationTtl: Math.max(60, windowSeconds * 2) });
  } catch {
    // Same reasoning: serving an uncounted request beats refusing a legitimate one.
  }

  return {
    allowed: true,
    limit,
    remaining: Math.max(0, limit - current - 1),
    resetAt,
    backend: store.kind,
  };
}

/** Headers describing the limit, for the response. */
export function rateLimitHeaders(result) {
  const headers = {
    'x-ratelimit-limit': String(result.limit),
    'x-ratelimit-remaining': String(result.remaining),
    'x-ratelimit-reset': String(Math.ceil(result.resetAt / 1000)),
  };
  if (result.skipped) headers['x-ratelimit-skipped'] = result.skipped;
  return headers;
}
