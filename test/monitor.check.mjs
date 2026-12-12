/**
 * Monitor checks: watchlist parsing, snapshot diffing, durable state, alert
 * dedupe and webhook payloads.
 *
 * The diff is pure, so most of this runs without a chain at all; the end-to-end
 * run uses the same fixture RPC as the scan tests, with `implSeed`/`paused`
 * options to simulate an upgrade and a pause landing between two runs.
 */

import { parseWatchlist, diffSnapshots, snapshotFromScan, runMonitor, readMonitorState, notify } from '../src/lib/monitor.js';
import { createMockFetch } from '../src/lib/mock-rpc.js';
import { scanProxy } from '../src/lib/fiat-token.js';
import { chainByKey } from '../src/lib/chains.js';

let fails = 0;
const check = (label, condition, extra) => {
  if (!condition) fails++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${condition || extra === undefined ? '' : `\n  ${extra}`}`);
};

const ADDRESS = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

/* ---------------------------------------------------------------- watchlist */

{
  const { entries, invalid } = parseWatchlist(` ethereum:${ADDRESS.toUpperCase()} , polygon:0x2791bca1f2de4661ed88a30c99a7a9449aa84174 `);
  check('watchlist parses two entries', entries.length === 2);
  check('watchlist lowercases', entries[0].address === ADDRESS);
  check('watchlist trims whitespace', entries[1].chain === 'polygon');

  const messy = parseWatchlist('ethereum, klingon:0xabc, ethereum:nothex, base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
  check('bad entries are reported, not dropped silently', messy.invalid.length === 3, JSON.stringify(messy.invalid));
  check('valid entry survives alongside bad ones', messy.entries.length === 1);

  const dupes = parseWatchlist(`ethereum:${ADDRESS},ethereum:${ADDRESS}`);
  check('duplicates collapse', dupes.entries.length === 1);

  check('empty watchlist is empty, not an error', parseWatchlist('').entries.length === 0);
  check('undefined watchlist is empty', parseWatchlist(undefined).entries.length === 0);
}

/* ---------------------------------------------------------------- diffing */

const base = {
  chain: 'ethereum',
  address: ADDRESS,
  implementation: '0x1111111111111111111111111111111111111111',
  implementationCodeHash: '0xaaaa',
  proxyCodeHash: '0xcccc',
  admin: '0x2222222222222222222222222222222222222222',
  adminKind: 'contract',
  paused: false,
  lastUpgradeBlock: 100,
  findingKeys: ['low:Upgrade authority is a contract'],
  lastError: null,
};

{
  check('first observation is a silent baseline', diffSnapshots(null, base).length === 0);

  const alerts = (next) => diffSnapshots(base, { ...base, ...next }).map((alert) => alert.code);

  check('unchanged snapshot produces no alerts', alerts({}).length === 0);
  check('implementation bytecode change alerts', alerts({ implementationCodeHash: '0xbbbb' }).includes('implementation-changed'));
  check('implementation pointer move alerts', alerts({ implementation: '0x3333333333333333333333333333333333333333' }).includes('implementation-address-changed'));
  check('admin change alerts', alerts({ admin: '0x4444444444444444444444444444444444444444' }).includes('admin-changed'));
  check('admin becoming an EOA alerts', alerts({ adminKind: 'eoa' }).includes('admin-became-eoa'));
  check('proxy bytecode change alerts', alerts({ proxyCodeHash: '0xdddd' }).includes('proxy-code-changed'));
  check('pause alerts', alerts({ paused: true }).includes('paused'));
  check('unpause is info only', diffSnapshots({ ...base, paused: true }, base)[0]?.severity === 'info');
  check('new upgrade block alerts', alerts({ lastUpgradeBlock: 120 }).includes('new-upgrade'));

  const newFinding = diffSnapshots(base, { ...base, findingKeys: [...base.findingKeys, 'high:Upgrade authority is a single EOA'] });
  check('new high finding alerts', newFinding.some((alert) => alert.code === 'new-finding' && alert.severity === 'high'));

  const newInfo = diffSnapshots(base, { ...base, findingKeys: [...base.findingKeys, 'info:Legacy zOS slots, not EIP-1967'] });
  check('new info finding stays quiet', newInfo.length === 0);

  const failed = diffSnapshots(base, { ...base, lastError: 'ECONNREFUSED' });
  check('scan failure alerts', failed[0]?.code === 'scan-failed');
  check(
    'same failure twice does not re-alert',
    diffSnapshots({ ...base, lastError: 'ECONNREFUSED' }, { ...base, lastError: 'ECONNREFUSED' }).length === 0,
  );
  check(
    'different failure alerts again',
    diffSnapshots({ ...base, lastError: 'ECONNREFUSED' }, { ...base, lastError: 'timeout' })[0]?.code === 'scan-failed',
  );
  check('recovery is noted', diffSnapshots({ ...base, lastError: 'boom' }, base)[0]?.code === 'scan-recovered');
}

/* ---------------------------------------------------------------- fake KV */

function fakeKv() {
  const store = new Map();
  return {
    kind: 'kv',
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

/* ---------------------------------------------------------- end-to-end run */

const env = { WATCHLIST: `ethereum:${ADDRESS}`, STATE: fakeKv() };
const scanWith = (options) =>
  scanProxy(chainByKey('ethereum'), ADDRESS, { fetchImpl: createMockFetch('standard', options) });

const first = await runMonitor(env, { fetchImpl: createMockFetch('standard'), notify: false });
check('first run reports a baseline', first.results[0]?.baseline === true);
check('first run sends no alerts', first.alerts.length === 0, JSON.stringify(first.alerts));
check('first run writes state to KV', env.STATE.store.size === 1);
check('state backend is kv', first.stateBackend === 'kv');

const steady = await runMonitor(env, { fetchImpl: createMockFetch('standard'), notify: false });
check('second identical run is quiet', steady.alerts.length === 0);

const upgraded = await runMonitor(env, { fetchImpl: createMockFetch('standard', { implSeed: 99 }), notify: false });
check('upgrade is detected end to end', upgraded.alerts.some((alert) => alert.code === 'implementation-changed'));
check('upgrade alert is critical', upgraded.alerts[0]?.severity === 'critical');
check('alert carries the target', upgraded.alerts[0]?.chain === 'ethereum' && upgraded.alerts[0]?.address === ADDRESS);

const pausedRun = await runMonitor(env, { fetchImpl: createMockFetch('standard', { implSeed: 99, paused: true }), notify: false });
check('pause is detected end to end', pausedRun.alerts.some((alert) => alert.code === 'paused'));

const brokenEnv = { WATCHLIST: `ethereum:${ADDRESS}`, STATE: fakeKv() };
const broken = await runMonitor(brokenEnv, {
  fetchImpl: async () => {
    throw new Error('ECONNREFUSED');
  },
  notify: false,
});
check('total RPC failure is recorded, not thrown', broken.results.length === 1 && broken.ok === true);
check(
  'a watch target that has never scanned still alerts',
  broken.alerts.length === 1 && broken.alerts[0].code === 'scan-failed',
  JSON.stringify(broken.alerts),
);

const brokenAgain = await runMonitor(brokenEnv, {
  fetchImpl: async () => {
    throw new Error('ECONNREFUSED');
  },
  notify: false,
});
check('repeated identical failure does not re-alert', brokenAgain.alerts.length === 0, JSON.stringify(brokenAgain.alerts));

const state = await readMonitorState(env);
check('state endpoint sees the target', state.watched === 1 && state.snapshots.length === 1);
check('state snapshot has the implementation hash', typeof state.snapshots[0].snapshot?.implementationCodeHash === 'string');
check('state reports the backend', state.stateBackend === 'kv');

/* ---------------------------------------------------------------- webhook */

{
  const calls = [];
  const webhookFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  };
  const result = await notify(
    { SLACK_WEBHOOK: 'https://hooks.slack.com/services/x' },
    [{ severity: 'critical', title: 'Implementation bytecode changed', detail: 'a → b', chain: 'ethereum', address: ADDRESS }],
    { fetchImpl: webhookFetch },
  );
  check('webhook is called', calls.length === 1);
  check('slack payload uses text', typeof calls[0]?.body.text === 'string' && calls[0].body.text.includes('CRITICAL'));
  check('webhook result reports success', result.ok === true);

  const discord = [];
  await notify(
    { ALERT_WEBHOOK: 'https://discord.com/api/webhooks/y' },
    [{ severity: 'high', title: 'Token is paused', detail: 'x', chain: 'base', address: ADDRESS }],
    { fetchImpl: async (url, init) => (discord.push(JSON.parse(init.body)), new Response('', { status: 204 })) },
  );
  check('discord payload uses content', typeof discord[0]?.content === 'string');

  const quiet = await notify({}, [{ severity: 'info', title: 'x', detail: 'y', chain: 'a', address: ADDRESS }], {});
  check('info-only never notifies', quiet.sent === 0 && /severities/.test(quiet.reason));

  const noHook = await notify({}, [{ severity: 'critical', title: 'x', detail: 'y', chain: 'a', address: ADDRESS }], {});
  check('missing webhook is reported, not an error', noHook.sent === 0 && /webhook/.test(noHook.reason));
}

/* ------------------------------------------------- snapshot shape from scan */

{
  const scan = await scanWith({});
  const snapshot = snapshotFromScan(scan);
  check('snapshot captures the diffable fields',
    snapshot.implementationCodeHash === scan.implementation.codeHash &&
      snapshot.admin === scan.admin.address &&
      snapshot.adminKind === scan.admin.kind &&
      snapshot.paused === scan.token.paused &&
      snapshot.proxyCodeHash === scan.contract.codeHash);
  check('snapshot has no error by default', snapshot.lastError === null);
}

console.log(fails ? `\n${fails} failure(s)` : '\nmonitor checks ok');
process.exit(fails ? 1 : 0);
