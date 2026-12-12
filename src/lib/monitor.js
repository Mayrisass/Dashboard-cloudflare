/**
 * The monitoring loop.
 *
 * The dashboard shows you state when you look. This compares state across looks
 * and tells you what moved. Everything interesting about this proxy is a change
 * in one of four fields: implementation address, implementation bytecode, admin,
 * or the proxy's own bytecode. Paused is worth a shout too.
 *
 * State lives in a KV namespace (`env.STATE`). Without one it falls back to
 * per-isolate memory, which is honest but useless across invocations — the
 * `stateBackend` field in the result says which one you got.
 */

import { chainByKey } from './chains.js';
import { scanProxy } from './fiat-token.js';
import { createMockFetch } from './mock-rpc.js';

const SNAPSHOT_PREFIX = 'snap:';
const NOTIFY_SEVERITIES = new Set(['critical', 'high', 'medium']);

/* ------------------------------------------------------------------ config */

/**
 * Parse WATCHLIST="ethereum:0xabc, polygon:0xdef".
 * Bad entries are reported, not silently dropped.
 */
export function parseWatchlist(raw) {
  const entries = [];
  const invalid = [];
  for (const part of String(raw || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const split = trimmed.indexOf(':');
    if (split < 0) {
      invalid.push(trimmed);
      continue;
    }
    const chain = trimmed.slice(0, split).trim().toLowerCase();
    const address = trimmed.slice(split + 1).trim().toLowerCase();
    if (!chainByKey(chain) || !/^0x[0-9a-f]{40}$/.test(address)) {
      invalid.push(trimmed);
      continue;
    }
    if (!entries.some((entry) => entry.chain === chain && entry.address === address)) {
      entries.push({ chain, address });
    }
  }
  return { entries, invalid };
}

function truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase());
}

/* ------------------------------------------------------------------ state */

const memory = new Map();

function openState(env) {
  const kv = env?.STATE;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    return {
      kind: 'kv',
      get: (key) => kv.get(key),
      put: (key, value) => kv.put(key, value),
    };
  }
  return {
    kind: 'memory',
    get: async (key) => memory.get(key) ?? null,
    put: async (key, value) => {
      memory.set(key, value);
    },
  };
}

const snapshotKey = (entry) => `${SNAPSHOT_PREFIX}${entry.chain}:${entry.address}`;

/* ------------------------------------------------------------------ snapshot */

/** Reduce a scan to the fields worth diffing. */
export function snapshotFromScan(scan) {
  return {
    chain: scan.chain.key,
    address: scan.address,
    blockNumber: scan.blockNumber,
    checkedAt: scan.fetchedAt,
    proxyCodeHash: scan.contract.codeHash,
    proxyStandard: scan.proxy.standard,
    implementation: scan.implementation.address,
    implementationCodeHash: scan.implementation.codeHash,
    admin: scan.admin.address,
    adminKind: scan.admin.kind,
    paused: scan.token.paused,
    symbol: scan.token.symbol,
    decimals: scan.token.decimals,
    lastUpgradeBlock: scan.events?.upgraded?.[0]?.blockNumber ?? null,
    findingKeys: (scan.findings || []).map((finding) => `${finding.severity}:${finding.title}`),
    lastError: null,
  };
}

const short = (value) => {
  if (!value) return 'none';
  return value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
};

/**
 * Compare two snapshots and return the alerts worth waking someone for.
 * Pure, so the interesting logic is testable without a chain or a clock.
 */
export function diffSnapshots(previous, next) {
  const alerts = [];
  const add = (severity, code, title, detail) => alerts.push({ severity, code, title, detail });

  if (!previous) {
    // First observation is the baseline, so there is nothing to diff. But a
    // baseline that is *already failing* must still be loud: otherwise a
    // watchlist entry with a typo'd address, or a dead RPC, stays silent
    // forever and the operator believes it is being watched.
    if (next.lastError) {
      add('high', 'scan-failed', 'Watch target cannot be scanned', next.lastError);
    }
    return alerts;
  }

  if (next.lastError) {
    if (previous.lastError !== next.lastError) {
      add('high', 'scan-failed', 'Scan started failing', `${next.lastError}`);
    }
    return alerts;
  }

  if (previous.lastError) {
    add('info', 'scan-recovered', 'Scan recovered', 'The target answers again.');
  }

  if (previous.implementationCodeHash !== next.implementationCodeHash) {
    add(
      'critical',
      'implementation-changed',
      'Implementation bytecode changed',
      `${short(previous.implementation)} ${short(previous.implementationCodeHash)} → ` +
        `${short(next.implementation)} ${short(next.implementationCodeHash)}`,
    );
  } else if (previous.implementation !== next.implementation) {
    // Same pointer, different address would mean two contracts at one address;
    // in practice this is the "pointer moved but code identical" case.
    add(
      'critical',
      'implementation-address-changed',
      'Implementation pointer moved',
      `${short(previous.implementation)} → ${short(next.implementation)} (identical bytecode)`,
    );
  }

  if (previous.proxyCodeHash !== next.proxyCodeHash) {
    add(
      'critical',
      'proxy-code-changed',
      'Proxy bytecode changed',
      `${short(previous.proxyCodeHash)} → ${short(next.proxyCodeHash)}. An immutable proxy ` +
        'should never do this: suspect a replaced contract at the same address.',
    );
  }

  if (previous.admin !== next.admin) {
    add(
      'critical',
      'admin-changed',
      'Admin changed',
      `${short(previous.admin)} (${previous.adminKind}) → ${short(next.admin)} (${next.adminKind})`,
    );
  } else if (previous.adminKind !== 'eoa' && next.adminKind === 'eoa') {
    add('high', 'admin-became-eoa', 'Admin slot now holds an EOA', `${short(next.admin)} has no code.`);
  }

  if (previous.paused !== next.paused && next.paused !== null) {
    add(
      next.paused ? 'high' : 'info',
      next.paused ? 'paused' : 'unpaused',
      next.paused ? 'Token is paused' : 'Token unpaused',
      next.paused ? 'Transfers are blocked for the whole token.' : 'Transfers are allowed again.',
    );
  }

  if (
    next.lastUpgradeBlock !== null &&
    previous.lastUpgradeBlock !== null &&
    next.lastUpgradeBlock > previous.lastUpgradeBlock
  ) {
    add(
      'critical',
      'new-upgrade',
      'New Upgraded event',
      `Block ${next.lastUpgradeBlock} (previous ${previous.lastUpgradeBlock})`,
    );
  }

  const known = new Set(previous.findingKeys || []);
  for (const key of next.findingKeys || []) {
    if (known.has(key)) continue;
    const [severity, ...rest] = key.split(':');
    if (severity === 'critical' || severity === 'high') {
      add(severity, 'new-finding', `New finding: ${rest.join(':')}`, 'Appeared since the last check.');
    }
  }

  return alerts;
}

/* ------------------------------------------------------------------ notify */

/** Slack-compatible webhook; also accepts Discord-style {content}. */
export async function notify(env, alerts, options = {}) {
  const webhook = env.SLACK_WEBHOOK || env.ALERT_WEBHOOK || '';
  const relevant = alerts.filter((alert) => NOTIFY_SEVERITIES.has(alert.severity));
  if (!relevant.length) return { sent: 0, reason: 'no alerting severities' };
  if (!webhook) return { sent: 0, reason: 'no webhook configured' };

  const fetchImpl = options.fetchImpl || fetch;
  const lines = relevant.map(
    (alert) =>
      `• *${alert.severity.toUpperCase()}* ${alert.title} — ${alert.detail}\n` +
      `  ${alert.chain} · ${alert.address}`,
  );
  const text = `FiatToken monitor: ${relevant.length} change(s)\n${lines.join('\n')}`;
  const payload = webhook.includes('discord') ? { content: text } : { text };

  try {
    const response = await fetchImpl(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { sent: 1, status: response.status, ok: response.ok };
  } catch (error) {
    return { sent: 0, error: error.message };
  }
}

/* ------------------------------------------------------------------ run */

/**
 * Scan every watched target, diff against the stored snapshot, persist, notify.
 *
 * @param {object} env      worker env (WATCHLIST, STATE, DEMO, RPC_*, webhooks)
 * @param {object} options  { fetchImpl, notify: boolean, force: boolean }
 */
export async function runMonitor(env = {}, options = {}) {
  const started = Date.now();
  const { entries, invalid } = parseWatchlist(env.WATCHLIST);
  const store = openState(env);
  const demo = truthy(env.DEMO) || truthy(env.DEMO_MODE);
  const scenario = env.DEMO_SCENARIO || 'standard';
  const fetchImpl = options.fetchImpl || (demo ? createMockFetch(scenario) : fetch);

  const results = [];
  const allAlerts = [];

  for (const entry of entries) {
    const chain = chainByKey(entry.chain);
    const key = snapshotKey(entry);
    let previous = null;
    try {
      const stored = await store.get(key);
      previous = stored ? JSON.parse(stored) : null;
    } catch {
      previous = null; // corrupt state should not stop the run
    }

    let next;
    try {
      const scan = await scanProxy(chain, entry.address, {
        fetchImpl,
        rpcUrl: demo ? undefined : env[`RPC_${entry.chain.toUpperCase()}`] || undefined,
        lookbackBlocks: Number(env.LOOKBACK_BLOCKS) || 50000,
      });
      next = snapshotFromScan(scan);
    } catch (error) {
      next = {
        ...(previous || { chain: entry.chain, address: entry.address }),
        checkedAt: new Date().toISOString(),
        lastError: error.message,
      };
    }

    const alerts = diffSnapshots(previous, next).map((alert) => ({
      ...alert,
      chain: entry.chain,
      address: entry.address,
    }));

    await store.put(key, JSON.stringify(next));

    results.push({
      chain: entry.chain,
      address: entry.address,
      baseline: !previous,
      error: next.lastError || null,
      alerts: alerts.length,
      implementation: next.implementation || null,
      implementationCodeHash: next.implementationCodeHash || null,
      admin: next.admin || null,
      adminKind: next.adminKind || null,
      paused: next.paused ?? null,
      checkedAt: next.checkedAt,
    });
    allAlerts.push(...alerts);
  }

  const notification = options.notify === false
    ? { sent: 0, reason: 'notifications disabled' }
    : await notify(env, allAlerts, { fetchImpl: options.webhookFetch || fetch });

  return {
    ok: true,
    stateBackend: store.kind,
    watched: entries.length,
    checked: results.length,
    invalid,
    alerts: allAlerts,
    results,
    notification,
    durationMs: Date.now() - started,
    demo,
  };
}

/** Read stored snapshots for the watched list, for the read-only API. */
export async function readMonitorState(env = {}) {
  const { entries, invalid } = parseWatchlist(env.WATCHLIST);
  const store = openState(env);
  const snapshots = [];
  for (const entry of entries) {
    let snapshot = null;
    try {
      const stored = await store.get(snapshotKey(entry));
      snapshot = stored ? JSON.parse(stored) : null;
    } catch {
      snapshot = null;
    }
    snapshots.push({ chain: entry.chain, address: entry.address, snapshot });
  }
  return { stateBackend: store.kind, watched: entries.length, invalid, snapshots };
}
