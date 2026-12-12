/**
 * Demo fixtures: a fake JSON-RPC endpoint.
 *
 * This is not a simulation of Ethereum — it is a stub that answers exactly the
 * handful of methods scanProxy() uses, so the real decoding/analysis path runs
 * end to end with no network. Every response is labelled demo in the API layer.
 *
 * Scenarios let you see the findings engine change its mind:
 *   standard -> legacy zOS slots, multisig admin
 *   eoa      -> legacy zOS slots, single-EOA admin
 *   mixed    -> both legacy and EIP-1967 pointers set
 */

import { selector } from './keccak.js';
import { strip0x } from './abi.js';
import {
  EVENTS,
  LEGACY_ADMIN_SLOT,
  LEGACY_IMPLEMENTATION_SLOT,
  EIP1967_ADMIN_SLOT,
  EIP1967_IMPLEMENTATION_SLOT,
  EIP1967_BEACON_SLOT,
} from './fiat-token.js';

export const DEMO_SCENARIOS = ['standard', 'eoa', 'mixed'];

const IMPLEMENTATION = '0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const MULTISIG_ADMIN = '0x9a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d';
const EOA_ADMIN = '0xe0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c';
// Synthetic on purpose: an earlier value collided with the Optimism USDC.e
// preset, so the fixture served implementation bytecode for that proxy address.
const SECOND_IMPLEMENTATION = '0x2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f';

const TOKEN_NAME = 'Demo USD Coin';
const TOKEN_SYMBOL = 'dUSDC';
const DECIMALS = 6;
const TOTAL_SUPPLY = 26_150_000_000n * 10n ** 6n;
const BLOCK_NUMBER = 23_950_000;

const ZERO_WORD = '0x' + '0'.repeat(64);
const word = (hex) => strip0x(hex).padStart(64, '0');
const uintWord = (value) => BigInt(value).toString(16).padStart(64, '0');
const boolWord = (value) => uintWord(value ? 1 : 0);

/** ABI-encode a single dynamic string as the full return payload. */
function stringPayload(text) {
  const bytes = new TextEncoder().encode(text);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const padded = hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');
  return uintWord(32) + uintWord(bytes.length) + padded;
}

/** Deterministic pseudo-bytecode so code hashes look real (and stay stable). */
function fakeBytecode(size, seed, markers = []) {
  let state = seed >>> 0;
  const chunks = [];
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chunks.push((state >>> 24).toString(16).padStart(2, '0'));
  }
  let body = chunks.join('');
  markers.forEach((marker, index) => {
    // Spread the markers evenly and keep offsets byte-aligned so none of them
    // overwrite each other (an earlier bug made the fixture deny its own
    // upgradeTo selector).
    const stride = Math.floor(body.length / (markers.length + 1));
    let at = stride * (index + 1);
    if (at % 2 !== 0) at -= 1;
    body = body.slice(0, at) + strip0x(marker) + body.slice(at + marker.length);
  });
  return '0x' + body;
}

const PROXY_MARKERS = [
  selector('admin()'),
  selector('implementation()'),
  selector('upgradeTo(address)'),
  selector('upgradeToAndCall(address,bytes)'),
  selector('changeAdmin(address)'),
];

/**
 * @param {string} scenario  'standard' | 'eoa' | 'mixed'
 * @param {{ implSeed?: number, paused?: boolean, tokenName?: string, symbol?: string }} [options]
 *   implSeed changes the implementation bytecode (and therefore its hash), which
 *   is how the monitor tests simulate an upgrade. paused flips paused().
 *   tokenName/symbol let tests feed hostile strings through the real decode path.
 */
export function createMockFetch(scenario = 'standard', options = {}) {
  const activeScenario = DEMO_SCENARIOS.includes(scenario) ? scenario : 'standard';
  const admin = activeScenario === 'eoa' ? EOA_ADMIN : MULTISIG_ADMIN;
  const mixed = activeScenario === 'mixed';
  const implSeed = Number.isFinite(options.implSeed) ? options.implSeed : 11;
  const paused = options.paused === true;
  const tokenName = options.tokenName ?? TOKEN_NAME;
  const tokenSymbol = options.symbol ?? TOKEN_SYMBOL;

  const proxyCode = fakeBytecode(2518, 7, PROXY_MARKERS);
  const implementationCode = fakeBytecode(14722, implSeed);
  const adminCode = activeScenario === 'eoa' ? '0x' : fakeBytecode(1842, 23);

  const slots = new Map([
    [LEGACY_ADMIN_SLOT.toLowerCase(), word(admin)],
    [LEGACY_IMPLEMENTATION_SLOT.toLowerCase(), word(IMPLEMENTATION)],
    [EIP1967_ADMIN_SLOT.toLowerCase(), mixed ? word(admin) : ZERO_WORD],
    [EIP1967_IMPLEMENTATION_SLOT.toLowerCase(), mixed ? word(SECOND_IMPLEMENTATION) : ZERO_WORD],
    [EIP1967_BEACON_SLOT.toLowerCase(), ZERO_WORD],
  ]);

  const getters = new Map([
    [selector('admin()'), '0x' + word(admin)],
    [selector('implementation()'), '0x' + word(IMPLEMENTATION)],
    [selector('name()'), '0x' + stringPayload(tokenName)],
    [selector('symbol()'), '0x' + stringPayload(tokenSymbol)],
    [selector('decimals()'), '0x' + uintWord(DECIMALS)],
    [selector('totalSupply()'), '0x' + uintWord(TOTAL_SUPPLY)],
    [selector('currency()'), '0x' + stringPayload('USD')],
    [selector('version()'), '0x' + stringPayload('2.2')],
    [selector('paused()'), '0x' + boolWord(paused)],
    [selector('pauser()'), '0x' + word(EOA_ADMIN)],
    [selector('blacklister()'), '0x' + word(EOA_ADMIN)],
    [selector('masterMinter()'), '0x' + word(MULTISIG_ADMIN)],
    [selector('owner()'), '0x' + word(MULTISIG_ADMIN)],
    [selector('mintingFinished()'), '0x' + boolWord(false)],
    [selector('balanceOf(address)'), '0x' + uintWord(1_500_000n * 10n ** 6n)],
    [selector('isBlacklisted(address)'), '0x' + boolWord(false)],
    [selector('isMinter(address)'), '0x' + boolWord(false)],
  ]);

  const log = (kind, blockOffset, txByte, data) => ({
    address: '0x' + 'aa'.repeat(20),
    topics: [],
    data,
    blockNumber: '0x' + (BLOCK_NUMBER - 200000 + blockOffset).toString(16),
    transactionHash: '0x' + txByte.repeat(32),
    logIndex: '0x1',
    kind,
  });

  const logs = [
    log('upgraded', 120, 'a1', '0x' + word(IMPLEMENTATION)),
    log('adminChanged', 40, 'b2', '0x' + word(activeScenario === 'eoa' ? EOA_ADMIN : MULTISIG_ADMIN) + word(admin)),
  ];

  function handle(method, params) {
    switch (method) {
      case 'eth_blockNumber':
        return '0x' + BLOCK_NUMBER.toString(16);
      case 'eth_chainId':
        return '0x1';
      case 'eth_getCode': {
        const target = String(params[0]).toLowerCase();
        if (target === IMPLEMENTATION || target === SECOND_IMPLEMENTATION) return implementationCode;
        if (target === admin) return adminCode;
        if (target === EOA_ADMIN) return '0x';
        return proxyCode;
      }
      case 'eth_getStorageAt':
        return slots.get(String(params[1]).toLowerCase()) || ZERO_WORD;
      case 'eth_call': {
        const data = strip0x(String(params[0]?.data || '')).toLowerCase();
        const callSelector = '0x' + data.slice(0, 8);
        if (getters.has(callSelector)) return getters.get(callSelector);
        throw { code: 3, message: 'execution reverted' };
      }
      case 'eth_getLogs': {
        const wanted = String(params[0]?.topics?.[0] || '').toLowerCase();
        const kind = wanted === EVENTS.upgraded.toLowerCase() ? 'upgraded' : 'adminChanged';
        return logs.filter((entry) => entry.kind === kind).map(({ kind: _kind, ...rest }) => rest);
      }
      default:
        throw { code: -32601, message: `method ${method} not supported by demo fixtures` };
    }
  }

  return async function mockFetch(_url, init) {
    const payload = JSON.parse(init.body);
    const respond = (request) => {
      try {
        return { jsonrpc: '2.0', id: request.id, result: handle(request.method, request.params || []) };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: error.code || -32000, message: error.message || 'demo rpc error' },
        };
      }
    };
    const body = Array.isArray(payload) ? payload.map(respond) : respond(payload);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}
