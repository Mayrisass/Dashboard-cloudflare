#!/usr/bin/env node
/**
 * Local dev server: static files + the same /api handler the Worker runs.
 *
 *   node scripts/dev-server.mjs            # live RPC (needs internet)
 *   DEMO=1 node scripts/dev-server.mjs     # fixtures, no network
 *   PORT=8787 HOST=0.0.0.0 ...
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from '../src/lib/api.js';
import { SECURITY_HEADERS } from '../src/lib/security.js';
import { clientIp } from '../src/lib/ratelimit.js';

const ROOT = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  // Mirror public/_headers: the Node server stands in for the edge, so it must
  // send the same policy or local behaviour differs from production.
  res.writeHead(status, { 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

async function serveStatic(req, res, pathname) {
  if (pathname === '/_headers' || pathname === '/_redirects') {
    // Consumed at deploy time by Cloudflare, never served.
    send(res, 404, 'Not found');
    return;
  }
  const requested = pathname === '/' ? '/index.html' : pathname;
  const safe = normalize(requested).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(ROOT, safe);

  if (!filePath.startsWith(ROOT)) {
    send(res, 403, 'Forbidden');
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(filePath);
    send(res, 200, body, {
      'content-type': CONTENT_TYPES[extname(filePath)] || 'application/octet-stream',
      'content-length': body.length,
    });
  } catch {
    // Single-page app behaviour: unknown paths fall back to the dashboard.
    try {
      const body = await readFile(join(ROOT, 'index.html'));
      send(res, 200, body, { 'content-type': CONTENT_TYPES['.html'] });
    } catch {
      send(res, 404, 'Not found');
    }
  }
}

/** Adapt a Node request into the Fetch Request the API expects. */
function toFetchRequest(req) {
  const host = req.headers.host || `${HOST}:${PORT}`;
  const url = new URL(req.url || '/', `http://${host}`);
  return new Request(url, { method: req.method, headers: req.headers });
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  try {
    const fetchRequest = toFetchRequest(req);

    if (fetchRequest.url.includes('/api/')) {
      const response = await handleApi(new URL(fetchRequest.url), process.env, {
        method: fetchRequest.method,
        headers: fetchRequest.headers,
        ip: clientIp(fetchRequest.headers) || req.socket.remoteAddress || null,
      });
      const body = Buffer.from(await response.arrayBuffer());
      const headers = Object.fromEntries(response.headers);
      send(res, response.status, body, headers);
    } else {
      await serveStatic(req, res, new URL(fetchRequest.url).pathname);
    }
  } catch (error) {
    send(res, 500, JSON.stringify({ ok: false, error: error.message }), {
      'content-type': 'application/json',
    });
  } finally {
    const ms = Date.now() - started;
    if (ms > 1500) console.log(`${req.method} ${req.url} ${ms}ms`);
  }
});

server.listen(PORT, HOST, () => {
  const mode = process.env.DEMO || process.env.DEMO_MODE ? 'DEMO fixtures' : 'live RPC';
  console.log(`FiatToken proxy monitor → http://${HOST}:${PORT}  (${mode})`);
  if (mode === 'live RPC') {
    console.log('If your network blocks public RPC endpoints, rerun with DEMO=1.');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
