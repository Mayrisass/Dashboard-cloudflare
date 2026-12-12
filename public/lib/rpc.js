// GENERATED FILE — source: src/lib/rpc.js. Edit the source and run `npm run sync:web`.

/**
 * JSON-RPC plumbing: batching, timeouts, fallback endpoints, and a couple of
 * small helpers the scan logic leans on.
 */

import { keccak256 } from './keccak.js';

export class RpcError extends Error {
  constructor(message, { method, endpoint, code, data } = {}) {
    super(message);
    this.name = 'RpcError';
    this.method = method;
    this.endpoint = endpoint;
    this.code = code;
    this.data = data;
  }
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/**
 * Send a batch (or single) JSON-RPC request.
 * `fetchImpl` is injectable so tests can stub the network.
 */
export async function rpcRequest(endpoint, payload, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const { signal, done } = withTimeout(timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new RpcError(`HTTP ${response.status} from RPC`, {
        endpoint,
        data: text.slice(0, 300),
      });
    }
    const json = await response.json();
    return json;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new RpcError(`RPC timeout after ${timeoutMs}ms`, { endpoint });
    }
    if (error instanceof RpcError) throw error;
    throw new RpcError(error.message || 'RPC request failed', { endpoint });
  } finally {
    done();
  }
}

/**
 * Run a list of {method, params} calls as one JSON-RPC batch.
 * Returns results in the same order; individual failures become {error}.
 * If the endpoint refuses batches, falls back to sequential single calls.
 */
export async function rpcBatch(endpoint, calls, options = {}) {
  if (calls.length === 0) return [];
  const payload = calls.map((call, id) => ({
    jsonrpc: '2.0',
    id,
    method: call.method,
    params: call.params || [],
  }));

  const json = await rpcRequest(endpoint, payload, options);

  if (Array.isArray(json)) {
    const byId = new Map(json.map((entry) => [entry.id, entry]));
    return payload.map((request) => {
      const entry = byId.get(request.id);
      if (!entry) return { error: { message: 'missing batch result' } };
      if (entry.error) return { error: entry.error };
      return { result: entry.result };
    });
  }

  if (json && json.error) {
    // Provider rejected the batch outright.
  } else if (calls.length === 1 && json && json.result !== undefined) {
    return [{ result: json.result }];
  }

  // Batch unsupported / ignored / rejected: retry one by one so one bad call
  // cannot take the whole scan down, and so results stay aligned with `calls`.
  const results = [];
  for (const call of calls) {
    try {
      const single = await rpcRequest(
        endpoint,
        { jsonrpc: '2.0', id: 1, method: call.method, params: call.params || [] },
        options,
      );
      results.push(single.error ? { error: single.error } : { result: single.result });
    } catch (error) {
      results.push({ error: { message: error.message } });
    }
  }
  return results;
}

/** One call, throwing on RPC error. */
export async function rpcCall(endpoint, method, params, options = {}) {
  const [result] = await rpcBatch(endpoint, [{ method, params }], options);
  if (result.error) {
    throw new RpcError(result.error.message || 'RPC error', { method, endpoint, ...result.error });
  }
  return result.result;
}

/** Strip 0x, lowercase. Returns '' for null/undefined. */
export function cleanHex(value) {
  if (!value || typeof value !== 'string') return '';
  return (value.startsWith('0x') ? value.slice(2) : value).toLowerCase();
}

/** Byte length of 0x-prefixed hex. */
export function hexByteLength(value) {
  const clean = cleanHex(value);
  return Math.floor(clean.length / 2);
}

/** keccak256 of hex-encoded data (e.g. contract bytecode). */
export function keccakOfHex(value) {
  const clean = cleanHex(value);
  if (clean.length === 0) return null;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return keccak256(bytes);
}

/** Extract an address from a 32-byte storage word. */
export function addressFromSlot(word) {
  const clean = cleanHex(word);
  if (!clean) return null;
  const tail = clean.slice(-40);
  return '0x' + tail.padStart(40, '0');
}

/** True when a storage word is entirely zero / missing. */
export function isZeroWord(word) {
  const clean = cleanHex(word);
  return clean === '' || /^0+$/.test(clean);
}

/** Run promise-returning tasks with limited concurrency. */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}
