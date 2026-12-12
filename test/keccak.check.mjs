/**
 * Keccak correctness.
 *
 * Three layers, because this module is the hot path and a silent hash change
 * would corrupt every selector, topic and storage slot in the project:
 *
 *   1. known vectors, including the two slot constants the contract asserts
 *   2. boundary lengths (rate size, +-1, multi-block)
 *   3. fuzz cross-check against the original BigInt implementation retained at
 *      test/reference/keccak-bigint.mjs
 */

import { keccak256, selector, topic } from '../src/lib/keccak.js';
import { keccak256BigInt } from './reference/keccak-bigint.mjs';

let fails = 0;
const check = (label, got, want) => {
  const ok = String(got).toLowerCase() === String(want).toLowerCase();
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : `\n  got  ${got}\n  want ${want}`}`);
};

/* ------------------------------------------------------------ known vectors */

check('keccak("")', keccak256(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
check(
  'keccak("abc")',
  keccak256('abc'),
  '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
);

// The contract asserts these two values against keccak256("org.zeppelinos.proxy.*").
check(
  'legacy implementation slot',
  keccak256('org.zeppelinos.proxy.implementation'),
  '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
);
check(
  'legacy admin slot',
  keccak256('org.zeppelinos.proxy.admin'),
  '0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b',
);

check('selector admin()', selector('admin()'), '0xf851a440');
check('selector implementation()', selector('implementation()'), '0x5c60da1b');
check('selector upgradeTo(address)', selector('upgradeTo(address)'), '0x3659cfe6');
check('selector upgradeToAndCall(address,bytes)', selector('upgradeToAndCall(address,bytes)'), '0x4f1ef286');
check('selector changeAdmin(address)', selector('changeAdmin(address)'), '0x8f283970');
check('selector balanceOf(address)', selector('balanceOf(address)'), '0x70a08231');
check('selector transfer(address,uint256)', selector('transfer(address,uint256)'), '0xa9059cbb');
check('selector totalSupply()', selector('totalSupply()'), '0x18160ddd');

check(
  'topic Transfer',
  topic('Transfer(address,address,uint256)'),
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
);
check(
  'topic Upgraded',
  topic('Upgraded(address)'),
  '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b',
);
check(
  'topic AdminChanged',
  topic('AdminChanged(address,address)'),
  '0x7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f',
);

/* -------------------------------------------------------- boundary lengths */

const boundary = [0, 1, 31, 32, 64, 100, 135, 136, 137, 271, 272, 273, 1000, 4096];
for (const length of boundary) {
  const input = new Uint8Array(length);
  for (let i = 0; i < length; i++) input[i] = (i * 37 + 11) & 0xff;
  check(`rate boundary ${length} B matches reference`, keccak256(input), keccak256BigInt(input));
}

/* --------------------------------------------------------------- fuzz check */

let state = 0x1a2b3c4d;
const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;

let fuzzFailures = 0;
for (let round = 0; round < 400; round++) {
  // Mix random lengths with the interesting sizes so both absorb paths run.
  const length = round % 20 === 0 ? boundary[round % boundary.length] : Math.floor(next() * 600);
  const input = new Uint8Array(length);
  for (let i = 0; i < length; i++) input[i] = Math.floor(next() * 256);

  const fast = keccak256(input);
  const reference = keccak256BigInt(input);
  if (fast !== reference) {
    fuzzFailures++;
    if (fuzzFailures <= 3) {
      console.log(`FAIL fuzz round ${round} (len ${length})\n  got  ${fast}\n  want ${reference}`);
    }
  }
}
if (fuzzFailures) fails++;
console.log(
  `${fuzzFailures ? 'FAIL' : 'PASS'} 400 fuzz inputs match the BigInt reference` +
    (fuzzFailures ? ` (${fuzzFailures} mismatches)` : ''),
);

/* ------------------------------------------------- interleaving / reuse safety */

// The permutation uses module-level scratch arrays. Interleaved calls of
// different lengths must not contaminate each other.
const a = keccak256('a'.repeat(136));
const b = keccak256('b'.repeat(300));
const a2 = keccak256('a'.repeat(136));
const b2 = keccak256('b'.repeat(300));
if (a !== a2 || b !== b2) fails++;
console.log(`${a === a2 && b === b2 ? 'PASS' : 'FAIL'} repeated interleaved calls are stable`);

console.log(fails ? `\n${fails} failure(s)` : '\nall keccak checks ok');
process.exit(fails ? 1 : 0);
