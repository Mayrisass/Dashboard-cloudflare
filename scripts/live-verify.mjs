#!/usr/bin/env node
/**
 * Live verification run.
 *
 * Points the real scan code at real RPC endpoints and checks the handful of,
 * facts the project currently only asserts against fixtures:
 *
 *   - the proxy really does use legacy zOS slots, with EIP-1967 left empty
 *   - storage slot and getter agree for both pointers
 *   - the admin really is a contract (multisig), not an EOA
 *   - the implementation has code, and we can hash it
 *   - the proxy answers ERC-20 metadata through delegatecall
 *
 * It also compares proxy bytecode hashes across chains: bridge deployments of
 * the same build should hash identically, and a mismatch is worth knowing.
 *
 *   node scripts/live-verify.mjs                     # all default targets
 *   node scripts/live-verify.mjs --only=ethereum     # one chain
 *   node scripts/live-verify.mjs --chain=ethereum --address=0x…
 *   node scripts/live-verify.mjs --rpc=https://your-node
 *   node scripts/live-verify.mjs --mock              # self-test, no network
 *
 * Writes live-verify-report.json and exits non-zero if any check fails.
 */

import { writeFile } from 'node:fs/promises';
import { chainByKey } from '../src/lib/chains.js';
import { scanProxy } from '../src/lib/fiat-token.js';
import { createMockFetch } from '../src/lib/mock-rpc.js';

const DEFAULT_TARGETS = [
  { chain: 'ethereum', label: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  { chain: 'polygon', label: 'USDC.e', address: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174' },
  { chain: 'arbitrum', label: 'USDC.e', address: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8' },
  { chain: 'optimism', label: 'USDC.e', address: '0x7F5c764cBc14f9669B88837ca1490cCa17c31607' },
  { chain: 'base', label: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { chain: 'avalanche', label: 'USDC', address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
];

/* ---------------------------------------------------------------- args */

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const has = (name) => args.includes(`--${name}`);

const mock = has('mock');
const rpc = value('rpc', '');
const lookback = Number(value('lookback', 50000));
const customChain = value('chain');
const customAddress = value('address');
const only = value('only')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

let targets = DEFAULT_TARGETS;
if (customChain && customAddress) {
  targets = [{ chain: customChain, label: 'custom', address: customAddress }];
} else if (only.length) {
  targets = targets.filter((target) => only.includes(target.chain));
}
if (!targets.length) {
  console.error('No targets selected. Try --only=ethereum or --chain=… --address=…');
  process.exit(2);
}

/* ---------------------------------------------------------------- checks */

/** The assertions this repo has only ever run against fixtures. */
function runChecks(scan) {
  const out = [];
  const check = (name, ok, detail = '') => out.push({ name, ok: Boolean(ok), detail: String(detail) });

  check('contract has code', scan.contract.isContract, `${scan.contract.codeSize} B`);
  check('legacy zOS pointers', scan.proxy.standard === 'zos-legacy', scan.proxy.standard);
  check(
    'EIP-1967 implementation empty',
    !scan.proxy.eip1967.implementation,
    scan.proxy.eip1967.implementation || 'empty',
  );
  check('implementation slot == getter', scan.proxy.signals.slotMatchesGetter);
  check('admin slot == getter', scan.proxy.signals.adminSlotMatchesGetter);
  check('implementation is a contract', scan.implementation.isContract, `${scan.implementation.codeSize} B`);
  check('admin is a contract', scan.admin.isContract, scan.admin.kind);
  check('decimals == 6', scan.token.decimals === 6, scan.token.decimals ?? 'n/a');
  check('symbol present', Boolean(scan.token.symbol), scan.token.symbol || 'none');

  return out;
}

const short = (value, head = 8, tail = 6) =>
  value && value.length > head + tail ? `${value.slice(0, head)}…${value.slice(-tail)}` : value || '—';

const address = (value) => (value ? short(value, 10, 6) : '—');
const pad = (text, width) => String(text).padEnd(width);

/* ---------------------------------------------------------------- run */

const started = Date.now();
const fetchImpl = mock ? createMockFetch('standard') : fetch;
const results = [];

console.log(mock ? 'MOCK RUN — fixtures, not chain data\n' : 'LIVE RUN\n');

for (const target of targets) {
  const chain = chainByKey(target.chain);
  const heading = `${target.chain} · ${target.label} · ${address(target.address)}`;

  if (!chain) {
    console.log(`── ${heading}`);
    console.log('   ✗ unknown chain (see src/lib/chains.js)\n');
    results.push({ ...target, error: 'unknown chain' });
    continue;
  }

  const startedAt = Date.now();
  try {
    const scan = await scanProxy(chain, target.address, {
      fetchImpl,
      rpcUrl: rpc || undefined,
      lookbackBlocks: lookback,
    });

    const checks = runChecks(scan);
    const failed = checks.filter((entry) => !entry.ok);
    const ms = Date.now() - startedAt;

    console.log(`── ${heading}   (${ms}ms)`);
    console.log(`   standard   ${scan.proxy.standard}`);
    console.log(
      `   admin      ${address(scan.admin.address)}  ${scan.admin.kind}` +
        (scan.admin.isContract ? `, ${scan.admin.codeSize} B` : ''),
    );
    console.log(
      `   impl       ${address(scan.implementation.address)}  ${scan.implementation.codeSize} B  ` +
        `sha ${short(scan.implementation.codeHash, 10, 8)}`,
    );
    console.log(
      `   token      ${scan.token.name ?? '—'} (${scan.token.symbol ?? '—'}) · ` +
        `${scan.token.decimals ?? '—'} decimals · ${scan.token.totalSupplyFormatted ?? '—'}` +
        `${scan.token.paused ? ' · PAUSED' : ''}`,
    );
    console.log(
      `   findings   ${scan.findings.map((finding) => finding.severity).join(', ') || 'none'}`,
    );
    console.log(
      `   checks     ${failed.length ? failed.map((entry) => `✗ ${entry.name}`).join('  ') : `all ${checks.length} passed`}`,
    );
    console.log('');

    results.push({
      chain: target.chain,
      label: target.label,
      chainId: scan.chain.chainId,
      address: scan.address,
      blockNumber: scan.blockNumber,
      latencyMs: scan.latencyMs,
      proxyStandard: scan.proxy.standard,
      proxyCodeHash: scan.contract.codeHash,
      legacyImplSlot: scan.proxy.legacy.implementation,
      legacyAdminSlot: scan.proxy.legacy.admin,
      eip1967Impl: scan.proxy.eip1967.implementation,
      eip1967Admin: scan.proxy.eip1967.admin,
      getterImpl: scan.proxy.getters.implementation,
      getterAdmin: scan.proxy.getters.admin,
      implementation: scan.implementation.address,
      implementationCodeHash: scan.implementation.codeHash,
      implementationCodeSize: scan.implementation.codeSize,
      admin: scan.admin.address,
      adminKind: scan.admin.kind,
      adminCodeSize: scan.admin.codeSize,
      token: {
        name: scan.token.name,
        symbol: scan.token.symbol,
        decimals: scan.token.decimals,
        totalSupply: scan.token.totalSupplyFormatted,
        paused: scan.token.paused,
        version: scan.token.version,
        currency: scan.token.currency,
      },
      roles: scan.roles,
      findings: scan.findings.map((finding) => ({ severity: finding.severity, title: finding.title })),
      events: {
        upgrades: scan.events.upgraded.length,
        adminChanges: scan.events.adminChanged.length,
        newestUpgradeBlock: scan.events.upgraded[0]?.blockNumber ?? null,
        note: scan.events.note,
      },
      checks,
      failedChecks: failed.map((entry) => entry.name),
    });
  } catch (error) {
    console.log(`── ${heading}`);
    console.log(`   ✗ scan failed: ${error.message}`);
    console.log(`     hint: ${mock ? 'fixtures only answer the scanner methods' : 'try --rpc=<your-node> or another chain'}\n`);
    results.push({ ...target, error: error.message });
  }
}

/* ---------------------------------------------------------------- cross-chain */

const scanned = results.filter((entry) => entry.proxyCodeHash);
const byHash = new Map();
for (const entry of scanned) {
  const key = entry.proxyCodeHash;
  if (!byHash.has(key)) byHash.set(key, []);
  byHash.get(key).push(entry.chain);
}

if (byHash.size > 0) {
  console.log('proxy bytecode across chains');
  for (const [hash, chains] of byHash) {
    console.log(`   ${short(hash, 12, 8)}  ${pad(`${chains.length} chain(s)`, 12)} ${chains.join(', ')}`);
  }
  console.log(
    byHash.size === 1
      ? '   → identical everywhere, as expected for one build\n'
      : '   → more than one build is in circulation; compare implementations too\n',
  );
}

/* ---------------------------------------------------------------- summary */

const failedTargets = results.filter((entry) => entry.error || entry.failedChecks?.length);
const totalChecks = scanned.reduce((sum, entry) => sum + entry.checks.length, 0);
const passedChecks = scanned.reduce(
  (sum, entry) => sum + entry.checks.filter((check) => check.ok).length,
  0,
);

console.log(`summary: ${scanned.length}/${results.length} scanned · ${passedChecks}/${totalChecks} checks passed · ${Date.now() - started}ms`);
if (failedTargets.length) {
  console.log('failures:');
  for (const entry of failedTargets) {
    console.log(`   ${entry.chain}: ${entry.error || entry.failedChecks.join(', ')}`);
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  mode: mock ? 'mock' : 'live',
  node: process.version,
  rpcOverride: rpc || null,
  lookbackBlocks: lookback,
  summary: {
    targets: results.length,
    scanned: scanned.length,
    checksPassed: passedChecks,
    checksTotal: totalChecks,
  },
  proxyBytecodeGroups: [...byHash].map(([hash, chains]) => ({ hash, chains })),
  results,
};

if (!has('no-write')) {
  await writeFile('live-verify-report.json', JSON.stringify(report, null, 2));
  console.log('report: live-verify-report.json');
}

console.log('\n--- paste this back ---');
console.log(JSON.stringify({
  mode: report.mode,
  summary: report.summary,
  proxyBytecodeGroups: report.proxyBytecodeGroups,
  results: results.map((entry) => ({
    chain: entry.chain,
    address: entry.address,
    error: entry.error,
    proxyStandard: entry.proxyStandard,
    eip1967Impl: entry.eip1967Impl,
    getterImplMatchesSlot: entry.checks?.find((c) => c.name === 'implementation slot == getter')?.ok,
    adminKind: entry.adminKind,
    admin: entry.admin,
    implementation: entry.implementation,
    implementationCodeHash: entry.implementationCodeHash,
    token: entry.token,
    findings: entry.findings,
    failedChecks: entry.failedChecks,
    upgradeNote: entry.events?.note,
  })),
}));

process.exit(failedTargets.length ? 1 : 0);
