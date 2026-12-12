/**
 * Browser-direct mode.
 *
 * The Worker normally does the scanning, which means the *server's* network
 * needs to reach an RPC. In some environments it cannot (locked-down sandboxes,
 * corporate egress, or a Worker whose RPC is rate-limited) — while the browser
 * you are sitting in front of can.
 *
 * This module runs the exact same scan code client-side. It exposes a single
 * function on `window` so the UI can use it without a bundler, and so tests can
 * substitute a stub.
 */

import { scanProxy } from '/lib/fiat-token.js';
import { chainByKey } from '/lib/chains.js';

/**
 * @param {object} options
 * @param {string} options.chain      chain key, e.g. "ethereum"
 * @param {string} options.address    proxy address
 * @param {string[]} options.endpoints RPC URLs to try, in order
 * @param {string} [options.watch]    optional holder/minter address
 * @param {number} [options.lookback] blocks of log history
 * @returns {Promise<{scan: object, endpoint: string, attempts: object[]}>}
 */
export async function directScan({ chain, address, endpoints, watch, lookback }) {
  const chainConfig = chainByKey(chain);
  if (!chainConfig) throw new Error(`Unknown chain "${chain}"`);

  const attempts = [];
  const list = (endpoints && endpoints.length ? endpoints : [chainConfig.rpc, ...chainConfig.rpcFallbacks]).filter(Boolean);

  for (const endpoint of list) {
    const started = Date.now();
    try {
      const scan = await scanProxy(chainConfig, address, {
        rpcUrl: endpoint,
        watchAddress: watch || undefined,
        lookbackBlocks: lookback || 50000,
      });
      attempts.push({ endpoint, ok: true, ms: Date.now() - started });
      return { scan, endpoint, attempts };
    } catch (error) {
      attempts.push({ endpoint, ok: false, ms: Date.now() - started, error: error.message });
    }
  }

  const failure = new Error(
    `No RPC endpoint answered from your browser (${list.length} tried). ` +
      'This is usually CORS or a blocked host on your network.',
  );
  failure.attempts = attempts;
  throw failure;
}

// A single seam for the UI (and for tests, which replace it).
window.directScan = directScan;

document.dispatchEvent(new Event('direct-scan-ready'));
