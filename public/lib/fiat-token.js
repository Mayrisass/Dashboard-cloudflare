// GENERATED FILE — source: src/lib/fiat-token.js. Edit the source and run `npm run sync:web`.

/**
 * FiatTokenProxy inspection.
 *
 * The whole point: this proxy keeps its pointers in *legacy zOS* storage slots,
 * not the EIP-1967 slots most tooling expects. So we read all of them, plus the
 * ABI getters, and then compare — disagreement between slot and getter is one of
 * the more interesting things you can catch on a proxy.
 */

import { decode, formatUnits, encodeCall, encodeAddress, describeRevert, ZERO_ADDRESS } from './abi.js';
import { selector, topic, keccak256 } from './keccak.js';
import { rpcBatch, addressFromSlot, isZeroWord, cleanHex, hexByteLength, keccakOfHex } from './rpc.js';

/* ------------------------------------------------------------------ constants */

/** keccak256("org.zeppelinos.proxy.implementation") — asserted in the contract. */
export const LEGACY_IMPLEMENTATION_SLOT = keccak256('org.zeppelinos.proxy.implementation');
/** keccak256("org.zeppelinos.proxy.admin") — asserted in the contract. */
export const LEGACY_ADMIN_SLOT = keccak256('org.zeppelinos.proxy.admin');

/**
 * EIP-1967 slots are keccak256(label) - 1. Derived here rather than pasted, and
 * covered by a test that checks the well-known values.
 */
function eip1967Slot(label) {
  const hash = BigInt(keccak256(label));
  return '0x' + (hash - 1n).toString(16).padStart(64, '0');
}

export const EIP1967_IMPLEMENTATION_SLOT = eip1967Slot('eip1967.proxy.implementation');
export const EIP1967_ADMIN_SLOT = eip1967Slot('eip1967.proxy.admin');
export const EIP1967_BEACON_SLOT = eip1967Slot('eip1967.proxy.beacon');

/** Proxy-level functions defined by AdminUpgradeabilityProxy / UpgradeabilityProxy. */
export const PROXY_FUNCTIONS = {
  admin: { signature: 'admin()', outputs: ['address'] },
  implementation: { signature: 'implementation()', outputs: ['address'] },
  upgradeTo: { signature: 'upgradeTo(address)', outputs: [] },
  upgradeToAndCall: { signature: 'upgradeToAndCall(address,bytes)', outputs: [] },
  changeAdmin: { signature: 'changeAdmin(address)', outputs: [] },
};

export const EVENTS = {
  upgraded: topic('Upgraded(address)'),
  adminChanged: topic('AdminChanged(address,address)'),
};

/**
 * Token getters probed through the proxy (delegatecall). Anything that reverts
 * or returns garbage is reported as unavailable rather than invented.
 */
export const TOKEN_READS = [
  { key: 'name', signature: 'name()', type: 'string' },
  { key: 'symbol', signature: 'symbol()', type: 'string' },
  { key: 'decimals', signature: 'decimals()', type: 'uint8' },
  { key: 'totalSupply', signature: 'totalSupply()', type: 'uint256' },
  { key: 'currency', signature: 'currency()', type: 'string' },
  { key: 'version', signature: 'version()', type: 'string' },
  { key: 'paused', signature: 'paused()', type: 'bool' },
  { key: 'pauser', signature: 'pauser()', type: 'address' },
  { key: 'blacklister', signature: 'blacklister()', type: 'address' },
  { key: 'masterMinter', signature: 'masterMinter()', type: 'address' },
  { key: 'owner', signature: 'owner()', type: 'address' },
  // Legacy: present on the original V1 deployments, removed from later
  // implementations (verified against circlefin/stablecoin-evm). Probed
  // opportunistically — a revert is expected on modern contracts, not a fault.
  { key: 'mintingFinished', signature: 'mintingFinished()', type: 'bool', legacy: true },
];

/** Token getters that modern implementations no longer expose. */
export const LEGACY_TOKEN_READS = TOKEN_READS.filter((read) => read.legacy).map((read) => read.signature);

/* ------------------------------------------------------------------ helpers */

function toQuantity(value) {
  return '0x' + BigInt(value).toString(16);
}

/** Parse a JSON-RPC quantity defensively; returns null instead of throwing. */
function parseQuantity(value) {
  if (typeof value !== 'string') return null;
  const clean = cleanHex(value);
  if (!clean || !/^[0-9a-f]+$/.test(clean)) return null;
  return Number(BigInt('0x' + clean));
}

function sameAddress(a, b) {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

function validAddress(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function looksLikeProxyBytecode(codeHex) {
  // A zOS AdminUpgradeabilityProxy dispatches four admin selectors and a
  // fallback. Presence of the selectors in the runtime code is a decent tell.
  const has = (signature) => codeHex.includes(selector(signature).slice(2));
  return {
    admin: has('admin()'),
    implementation: has('implementation()'),
    upgradeTo: has('upgradeTo(address)'),
    upgradeToAndCall: has('upgradeToAndCall(address,bytes)'),
    changeAdmin: has('changeAdmin(address)'),
  };
}

/* ------------------------------------------------------------------ scan */

/**
 * Inspect `address` on `chain`.
 *
 * @param {object} chain   entry from src/lib/chains.js
 * @param {string} address 0x-prefixed 20-byte address
 * @param {object} options { fetchImpl, rpcUrl, lookbackBlocks, watchAddress, demo }
 */
export async function scanProxy(chain, address, options = {}) {
  const started = Date.now();
  const endpoint = options.rpcUrl || chain.rpc;
  const fetchImpl = options.fetchImpl || fetch;
  const warnings = [];

  if (!validAddress(address)) {
    throw new Error(`Not a valid address: ${address}`);
  }

  const calls = [
    { key: 'blockNumber', method: 'eth_blockNumber', params: [] },
    { key: 'code', method: 'eth_getCode', params: [address, 'latest'] },
    { key: 'legacyAdmin', method: 'eth_getStorageAt', params: [address, LEGACY_ADMIN_SLOT, 'latest'] },
    { key: 'legacyImpl', method: 'eth_getStorageAt', params: [address, LEGACY_IMPLEMENTATION_SLOT, 'latest'] },
    { key: 'eip1967Admin', method: 'eth_getStorageAt', params: [address, EIP1967_ADMIN_SLOT, 'latest'] },
    { key: 'eip1967Impl', method: 'eth_getStorageAt', params: [address, EIP1967_IMPLEMENTATION_SLOT, 'latest'] },
    { key: 'beacon', method: 'eth_getStorageAt', params: [address, EIP1967_BEACON_SLOT, 'latest'] },
    { key: 'callAdmin', method: 'eth_call', params: [{ to: address, data: selector('admin()') }, 'latest'] },
    { key: 'callImpl', method: 'eth_call', params: [{ to: address, data: selector('implementation()') }, 'latest'] },
  ];

  const first = await rpcBatch(endpoint, calls, { fetchImpl });
  const result = {};
  calls.forEach((call, index) => {
    result[call.key] = first[index];
  });

  // If the very first call failed, the endpoint is unusable — surface that
  // instead of rendering a dashboard full of nulls.
  if (result.blockNumber.error && !result.code.result) {
    throw new Error(
      `RPC ${endpoint} did not answer: ${result.blockNumber.error.message || 'unknown error'}`,
    );
  }

  const blockNumber = parseQuantity(result.blockNumber.result);
  const codeHex = cleanHex(result.code.result);
  const codeSize = hexByteLength(codeHex);
  const isContract = codeSize > 0;

  const proxy = {
    standard: 'none',
    legacy: {
      implementationSlot: LEGACY_IMPLEMENTATION_SLOT,
      adminSlot: LEGACY_ADMIN_SLOT,
      implementationWord: result.legacyImpl.result || null,
      adminWord: result.legacyAdmin.result || null,
      implementation: isZeroWord(result.legacyImpl.result)
        ? null
        : addressFromSlot(result.legacyImpl.result),
      admin: isZeroWord(result.legacyAdmin.result) ? null : addressFromSlot(result.legacyAdmin.result),
    },
    eip1967: {
      implementationSlot: EIP1967_IMPLEMENTATION_SLOT,
      adminSlot: EIP1967_ADMIN_SLOT,
      beaconSlot: EIP1967_BEACON_SLOT,
      implementationWord: result.eip1967Impl.result || null,
      adminWord: result.eip1967Admin.result || null,
      beaconWord: result.beacon.result || null,
      implementation: isZeroWord(result.eip1967Impl.result)
        ? null
        : addressFromSlot(result.eip1967Impl.result),
      admin: isZeroWord(result.eip1967Admin.result) ? null : addressFromSlot(result.eip1967Admin.result),
      beacon: isZeroWord(result.beacon.result) ? null : addressFromSlot(result.beacon.result),
    },
    getters: {
      admin: null,
      implementation: null,
    },
  };

  if (result.callAdmin.result) {
    const decoded = decode(['address'], result.callAdmin.result);
    proxy.getters.admin = decoded.ok ? decoded.values[0] : null;
  }
  if (result.callImpl.result) {
    const decoded = decode(['address'], result.callImpl.result);
    proxy.getters.implementation = decoded.ok ? decoded.values[0] : null;
  }

  // Which pointer do we trust? The storage slot is the source of truth; the
  // getter is what everyone else believes. We report both and compare.
  const implementation =
    proxy.getters.implementation && proxy.getters.implementation !== ZERO_ADDRESS
      ? proxy.getters.implementation
      : proxy.legacy.implementation || proxy.eip1967.implementation;

  const admin =
    proxy.getters.admin && proxy.getters.admin !== ZERO_ADDRESS
      ? proxy.getters.admin
      : proxy.legacy.admin || proxy.eip1967.admin;

  const legacySet = Boolean(proxy.legacy.implementation);
  const eip1967Set = Boolean(proxy.eip1967.implementation) || Boolean(proxy.eip1967.beacon);
  proxy.standard = legacySet && eip1967Set ? 'mixed' : legacySet ? 'zos-legacy' : eip1967Set ? 'eip1967' : 'none';

  if (isContract) {
    proxy.selectors = looksLikeProxyBytecode(codeHex);
  }

  // Slot-vs-getter agreement is used both for the UI and for the findings.
  proxy.signals = {
    slotMatchesGetter:
      !proxy.legacy.implementation && !proxy.eip1967.implementation
        ? true
        : sameAddress(implementation, proxy.legacy.implementation || proxy.eip1967.implementation),
    adminSlotMatchesGetter:
      !proxy.legacy.admin && !proxy.eip1967.admin
        ? true
        : sameAddress(admin, proxy.legacy.admin || proxy.eip1967.admin),
  };

  /* ------------------------------------------------------- implementation + admin */

  const second = await rpcBatch(
    endpoint,
    [
      implementation
        ? { method: 'eth_getCode', params: [implementation, 'latest'] }
        : { method: 'eth_blockNumber', params: [] },
      admin ? { method: 'eth_getCode', params: [admin, 'latest'] } : { method: 'eth_blockNumber', params: [] },
    ],
    { fetchImpl },
  ).catch((error) => {
    warnings.push(`Could not fetch code for implementation/admin: ${error.message}`);
    return [{}, {}];
  });

  const implementationCode = implementation ? second[0]?.result : null;
  const adminCode = admin ? second[1]?.result : null;
  const implementationIsContract = hexByteLength(implementationCode) > 0;
  const adminIsContract = hexByteLength(adminCode) > 0;

  /* ------------------------------------------------------- token state (delegatecall) */

  const tokenCalls = TOKEN_READS.map((read) => ({
    key: read.key,
    method: 'eth_call',
    params: [{ to: address, data: selector(read.signature) }, 'latest'],
  }));

  const tokenFields = {};
  const tokenErrors = {};

  if (isContract) {
    const tokenResults = await rpcBatch(endpoint, tokenCalls, { fetchImpl });
    tokenCalls.forEach((call, index) => {
      const outcome = tokenResults[index] || {};
      const read = TOKEN_READS.find((entry) => entry.key === call.key);
      if (outcome.error) {
        tokenErrors[call.key] = outcome.error.message || 'call failed';
        return;
      }
      const payload = outcome.result;
      if (!payload || payload === '0x') {
        tokenErrors[call.key] = 'no return data';
        return;
      }
      const decoded = decode([read.type], payload);
      if (!decoded.ok) {
        tokenErrors[call.key] = decoded.reason;
        return;
      }
      tokenFields[call.key] = decoded.values[0];
    });
  }

  const decimals = tokenFields.decimals !== undefined ? Number(tokenFields.decimals) : null;
  const totalSupplyRaw = tokenFields.totalSupply || null;

  /* ------------------------------------------------------- optional watch address */

  let watch = null;
  if (options.watchAddress && validAddress(options.watchAddress) && isContract) {
    const watchAddress = options.watchAddress;
    const watchResults = await rpcBatch(
      endpoint,
      [
        { method: 'eth_call', params: [{ to: address, data: encodeCall(selector('balanceOf(address)'), encodeAddress(watchAddress)) }, 'latest'] },
        { method: 'eth_call', params: [{ to: address, data: encodeCall(selector('isBlacklisted(address)'), encodeAddress(watchAddress)) }, 'latest'] },
        { method: 'eth_call', params: [{ to: address, data: encodeCall(selector('isMinter(address)'), encodeAddress(watchAddress)) }, 'latest'] },
      ],
      { fetchImpl },
    ).catch(() => []);
    const balance = watchResults[0]?.result ? decode(['uint256'], watchResults[0].result) : { ok: false };
    const blacklisted = watchResults[1]?.result ? decode(['bool'], watchResults[1].result) : { ok: false };
    const minter = watchResults[2]?.result ? decode(['bool'], watchResults[2].result) : { ok: false };
    watch = {
      address: watchAddress,
      balance: balance.ok ? balance.values[0] : null,
      balanceFormatted: balance.ok && decimals !== null ? formatUnits(balance.values[0], decimals) : null,
      blacklisted: blacklisted.ok ? blacklisted.values[0] : null,
      minter: minter.ok ? minter.values[0] : null,
    };
  }

  /* ------------------------------------------------------- upgrade history */

  const events = await readUpgradeHistory(endpoint, address, blockNumber, {
    fetchImpl,
    lookbackBlocks: options.lookbackBlocks,
  });

  /* ------------------------------------------------------- findings */

  const findings = buildFindings({
    chain,
    address,
    isContract,
    codeSize,
    codeHash: isContract ? keccakOfHex(codeHex) : null,
    proxy,
    implementation,
    implementationIsContract,
    implementationCodeSize: hexByteLength(implementationCode),
    admin,
    adminIsContract,
    adminCodeSize: hexByteLength(adminCode),
    tokenFields,
    tokenErrors,
    legacySet,
    eip1967Set,
    events,
  });

  return {
    chain: {
      key: chain.key,
      chainId: chain.chainId,
      name: chain.name,
      explorer: chain.explorer,
      accent: chain.accent,
    },
    address: address.toLowerCase(),
    demo: Boolean(options.demo),
    rpcEndpoint: endpoint.replace(/\/\/.*@/, '//***@'),
    blockNumber,
    fetchedAt: new Date().toISOString(),
    latencyMs: Date.now() - started,
    contract: {
      isContract,
      codeSize,
      codeHash: isContract ? keccakOfHex(codeHex) : null,
    },
    proxy: {
      standard: proxy.standard,
      legacy: proxy.legacy,
      eip1967: proxy.eip1967,
      getters: proxy.getters,
      selectors: proxy.selectors || null,
      signals: proxy.signals,
    },
    implementation: {
      address: implementation || null,
      isContract: implementationIsContract,
      codeSize: hexByteLength(implementationCode),
      codeHash: implementationIsContract ? keccakOfHex(implementationCode) : null,
    },
    admin: {
      address: admin || null,
      isContract: adminIsContract,
      codeSize: hexByteLength(adminCode),
      codeHash: adminIsContract ? keccakOfHex(adminCode) : null,
      kind: adminIsContract ? 'contract' : admin ? 'eoa' : 'none',
    },
    token: {
      name: tokenFields.name ?? null,
      symbol: tokenFields.symbol ?? null,
      decimals,
      totalSupply: totalSupplyRaw,
      totalSupplyFormatted:
        totalSupplyRaw && decimals !== null ? formatUnits(totalSupplyRaw, decimals) : null,
      currency: tokenFields.currency ?? null,
      version: tokenFields.version ?? null,
      paused: tokenFields.paused ?? null,
      mintingFinished: tokenFields.mintingFinished ?? null,
      errors: tokenErrors,
    },
    roles: {
      owner: tokenFields.owner ?? null,
      masterMinter: tokenFields.masterMinter ?? null,
      pauser: tokenFields.pauser ?? null,
      blacklister: tokenFields.blacklister ?? null,
    },
    watch,
    events,
    findings,
    warnings,
  };
}

/* ------------------------------------------------------------------ events */

async function readUpgradeHistory(endpoint, address, blockNumber, options) {
  const { fetchImpl, lookbackBlocks = 200000 } = options;
  const empty = {
    range: null,
    upgraded: [],
    adminChanged: [],
    truncated: false,
    note: null,
  };
  if (blockNumber === null) return { ...empty, note: 'block number unavailable' };

  const fromBlockFor = (lookback) => Math.max(0, blockNumber - lookback);
  const ladder = [lookbackBlocks, 50000, 10000, 2000].filter(
    (value, index, all) => value <= lookbackBlocks && all.indexOf(value) === index,
  );

  let lastError = null;
  for (const lookback of ladder) {
    const topicCalls = [
      { method: 'eth_getLogs', params: [{ address, fromBlock: toQuantity(fromBlockFor(lookback)), toBlock: 'latest', topics: [EVENTS.upgraded] }] },
      { method: 'eth_getLogs', params: [{ address, fromBlock: toQuantity(fromBlockFor(lookback)), toBlock: 'latest', topics: [EVENTS.adminChanged] }] },
    ];
    try {
      const results = await rpcBatch(endpoint, topicCalls, { fetchImpl });
      const failed = results.find((entry) => entry.error);
      if (failed) {
        lastError = failed.error.message;
        continue;
      }
      const upgraded = (results[0].result || []).map(decodeUpgraded).filter(Boolean);
      const adminChanged = (results[1].result || []).map(decodeAdminChanged).filter(Boolean);
      return {
        range: {
          fromBlock: fromBlockFor(lookback),
          toBlock: blockNumber,
          blocks: lookback,
          effectiveLookback: lookback,
        },
        upgraded: upgraded.sort((a, b) => b.blockNumber - a.blockNumber),
        adminChanged: adminChanged.sort((a, b) => b.blockNumber - a.blockNumber),
        truncated: lookback < lookbackBlocks,
        note:
          upgraded.length === 0 && adminChanged.length === 0
            ? `No upgrade or admin-change events in the last ${lookback.toLocaleString('en-US')} blocks`
            : null,
      };
    } catch (error) {
      lastError = error.message;
    }
  }

  return { ...empty, note: `Could not read logs: ${lastError || 'unknown error'}` };
}

function decodeUpgraded(log) {
  if (!log || !log.data) return null;
  const decoded = decode(['address'], log.data);
  if (!decoded.ok) return null;
  return {
    type: 'Upgraded',
    blockNumber: parseQuantity(log.blockNumber),
    transactionHash: log.transactionHash,
    implementation: decoded.values[0],
    logIndex: parseQuantity(log.logIndex) ?? 0,
  };
}

function decodeAdminChanged(log) {
  if (!log || !log.data) return null;
  const decoded = decode(['address', 'address'], log.data);
  if (!decoded.ok) return null;
  return {
    type: 'AdminChanged',
    blockNumber: parseQuantity(log.blockNumber),
    transactionHash: log.transactionHash,
    previousAdmin: decoded.values[0],
    newAdmin: decoded.values[1],
    logIndex: parseQuantity(log.logIndex) ?? 0,
  };
}

/* ------------------------------------------------------------------ findings */

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

function buildFindings(context) {
  const findings = [];
  const add = (severity, title, detail, hint) => findings.push({ severity, title, detail, hint });

  if (!context.isContract) {
    add(
      'critical',
      'No contract at this address',
      `The address holds ${context.codeSize} bytes of code on ${context.chain.name}. Nothing will delegate here, and any UI pointing at it is wrong.`,
      'Double-check the address and the selected chain.',
    );
    return findings;
  }

  const { proxy } = context;

  if (proxy.standard === 'none') {
    add(
      'medium',
      'No proxy pointers found',
      'Neither the legacy zOS slots nor the EIP-1967 slots hold an implementation address. This looks like a plain (non-proxy) contract, or a proxy that uses a custom slot layout.',
      'Upgrade risk is lower, but any "is this the official token?" check now depends on the bytecode itself.',
    );
  }

  if (proxy.standard === 'zos-legacy') {
    add(
      'info',
      'Legacy zOS slots, not EIP-1967',
      'Implementation and admin live at keccak256("org.zeppelinos.proxy.implementation") and keccak256("org.zeppelinos.proxy.admin"). Tools that only read the standard EIP-1967 slots will report this proxy as "not a proxy" or show the wrong implementation.',
      'Read both slot families — that is exactly what this dashboard does.',
    );
  }

  if (proxy.standard === 'mixed') {
    add(
      'critical',
      'Both slot families are populated',
      'The proxy has a legacy zOS implementation pointer AND an EIP-1967 pointer. A genuine FiatTokenProxy only ever writes the legacy slots, so two populated families usually means a second proxy layer, a migrated proxy, or an impostor contract built to look legitimate to different tools.',
      'Compare each pointer against the address you expected, and read the proxy bytecode hash.',
    );
  }

  if (proxy.eip1967.beacon) {
    add(
      'medium',
      'Beacon pointer is set',
      `The EIP-1967 beacon slot points at ${proxy.eip1967.beacon}. An upgradeable beacon can change the implementation for every proxy that references it, which is a different (and broader) trust model than this contract implements.`,
      'Confirm the beacon owner before trusting implementation reads.',
    );
  }

  if (!proxy.signals.slotMatchesGetter) {
    add(
      'critical',
      'implementation() disagrees with the storage slot',
      `The getter returns ${context.proxy.getters.implementation}, the slot holds ${proxy.legacy.implementation || proxy.eip1967.implementation}. Only one of them actually receives the delegatecall, so tooling that trusts the getter may be watching the wrong contract.`,
      'Trust the slot for what executes; treat the getter as a claim to be verified.',
    );
  }

  if (!proxy.signals.adminSlotMatchesGetter) {
    add(
      'critical',
      'admin() disagrees with the storage slot',
      `The getter returns ${proxy.getters.admin}, the slot holds ${proxy.legacy.admin || proxy.eip1967.admin}. Whoever controls the slot — not the getter — can upgrade this contract.`,
      'Do not rely on admin() alone when assessing upgrade authority.',
    );
  }

  if (!context.implementation) {
    add(
      'critical',
      'No implementation address',
      'The proxy points at nothing. Every call either reverts or falls through to nothing, so the token is dead until an admin sets an implementation.',
      'If this is freshly deployed, upgradeTo() has not been called yet — and the admin slot may still be uninitialised.',
    );
  } else if (!context.implementationIsContract) {
    add(
      'critical',
      'Implementation has no code',
      `The implementation pointer is ${context.implementation} but no code lives there.`,
      'The proxy is bricked. Only an admin upgrade can repair it.',
    );
  }

  if (!context.admin) {
    add(
      'critical',
      'No admin recorded',
      'The admin slot is empty. In this contract the constructor sets msg.sender as admin, so an empty admin slot means the proxy was never properly initialised — or the slot was overwritten by an implementation that collided with it.',
      'Treat upgrade authority as unknown, not absent: whoever can trigger initialisation may claim it.',
    );
  } else if (!context.adminIsContract) {
    add(
      'high',
      'Upgrade authority is a single EOA',
      `${context.admin} is an externally owned account: one private key can replace the implementation and therefore rewrite every balance, allowance and blacklist entry. There is no timelock between that key signing and the change taking effect.`,
      'For a production token, compare this against the published admin (a multisig). If it is not the documented address, that is an incident.',
    );
  } else {
    add(
      'low',
      'Upgrade authority is a contract',
      `${context.admin} holds ${context.adminCodeSize} bytes of code, so upgrades go through contract logic — typically a multisig or a timelock. On-chain code does not prove it is a multisig, or that its threshold and signer set are sane.`,
      'Verify the multisig/timelock configuration out-of-band and record the signer set.',
    );
  }

  if (context.proxy.selectors && !context.proxy.selectors.upgradeTo) {
    add(
      'medium',
      'Proxy bytecode lacks upgradeTo()',
      'The expected admin selectors were not found in the runtime bytecode, so this is probably not the FiatTokenProxy build in this repo even though the slots look similar.',
      'Compare the code hash against the known-good deployment for this chain.',
    );
  }

  if (context.proxy.selectors && context.proxy.selectors.upgradeToAndCall) {
    add(
      'info',
      'upgradeToAndCall is available to the admin',
      'The admin can swap the implementation and run an arbitrary call in the same transaction. Inside that call msg.sender is the proxy itself, so any initialiser the new implementation exposes is effectively callable by the admin — and if the implementation leaves an initialiser unguarded, by anyone.',
      'After any upgrade, check that no public initialiser was left callable.',
    );
  }

  const nameFailed = Boolean(context.tokenErrors.name);
  if (nameFailed) {
    add(
      'medium',
      'Implementation does not answer name()',
      'The delegatecall target did not return ERC-20 metadata. It may be a different kind of contract, a paused/malformed token, or an implementation that expects initialisation first.',
      'Read the implementation address directly to see what it actually is.',
    );
  }

  if (context.tokenFields.paused === true) {
    add(
      'high',
      'Token is paused',
      'Transfers are currently blocked for the whole token by the pauser role.',
      'Expect failed transfers; a pause is a privileged action worth alerting on.',
    );
  }

  if (context.tokenFields.mintingFinished === true) {
    add('info', 'mintingFinished is true', 'The legacy finalize() path has been closed, so masterMinter-driven minting is capped by the remaining minter allowances.', null);
  }

  if (context.events && !context.events.note && context.events.upgraded.length > 0) {
    const latest = context.events.upgraded[0];
    add(
      'info',
      `Last upgrade at block ${latest.blockNumber.toLocaleString('en-US')}`,
      `Upgraded(${latest.implementation}) emitted in tx ${latest.transactionHash}.`,
      'Diff the new implementation bytecode against the previous one before trusting it.',
    );
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return findings;
}

/** Best-effort human summary of a revert from a direct implementation read. */
export function explain(data) {
  return describeRevert(data);
}
