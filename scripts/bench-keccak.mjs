#!/usr/bin/env node
/**
 * Benchmark the keccak core against the original BigInt implementation.
 *
 * This exists because the hash cost decides whether the dashboard fits inside
 * Cloudflare's 10 ms free-plan CPU budget: a scan hashes the proxy (~2.5 KB),
 * the implementation (~15 KB) and the admin contract (~2 KB).
 *
 *   node scripts/bench-keccak.mjs
 */

import { keccak256 } from '../src/lib/keccak.js';
import { keccakOfHex } from '../src/lib/rpc.js';
import { keccak256BigInt } from '../test/reference/keccak-bigint.mjs';

const SIZES = [
  { label: 'proxy', bytes: 2518, iterations: 200 },
  { label: 'admin', bytes: 1842, iterations: 200 },
  { label: 'implementation', bytes: 14722, iterations: 100 },
  { label: 'large', bytes: 24576, iterations: 60 },
];

const hexByte = (i) => ((i * 37 + 11) % 256).toString(16).padStart(2, '0');

function payload(bytes) {
  const parts = new Array(bytes);
  for (let i = 0; i < bytes; i++) parts[i] = hexByte(i);
  const hex = '0x' + parts.join('');
  const clean = hex.slice(2);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The old end-to-end path: hex string -> bytes -> BigInt keccak. */
function keccakOfHexReference(hex) {
  const clean = hex.slice(2);
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return keccak256BigInt(bytes);
}

function hexPayload(bytes) {
  const clean = payload(bytes);
  let out = '0x';
  for (const byte of clean) out += byte.toString(16).padStart(2, '0');
  return out;
}

function time(fn, input, iterations) {
  // Warm up so the JIT is not part of the measurement.
  for (let i = 0; i < Math.min(20, iterations); i++) fn(input);
  const started = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) fn(input);
  return Number(process.hrtime.bigint() - started) / 1e6 / iterations;
}

console.log(`node ${process.version} · ${process.arch}\n`);
console.log('size          bytes    fast (32-bit)   reference (BigInt)   speedup');

const perSize = new Map();
for (const { label, bytes, iterations } of SIZES) {
  const input = payload(bytes);
  const fast = time(keccak256, input, iterations);
  const slow = time(keccak256BigInt, input, iterations);
  perSize.set(bytes, fast);
  console.log(
    `${label.padEnd(14)}${String(bytes).padStart(6)}` +
      `${fast.toFixed(2).padStart(12)} ms${slow.toFixed(2).padStart(15)} ms` +
      `${(slow / fast).toFixed(1).padStart(9)}x`,
  );
}

/* ------------------------------------------------- end-to-end, as a scan runs it */

console.log('\nend-to-end keccakOfHex (hex parse + hash), as a scan does it');

const scanSizes = [
  { label: 'proxy', bytes: 2518 },
  { label: 'admin', bytes: 1842 },
  { label: 'implementation', bytes: 14722 },
];

let before = 0;
let after = 0;
for (const { label, bytes } of scanSizes) {
  const hex = hexPayload(bytes);
  const iterations = bytes > 10000 ? 40 : 100;
  const fast = time(keccakOfHex, hex, iterations);
  const slow = time(keccakOfHexReference, hex, iterations);
  before += slow;
  after += fast;
  console.log(
    `${label.padEnd(16)}${String(bytes).padStart(6)} B` +
      `${fast.toFixed(2).padStart(11)} ms${slow.toFixed(2).padStart(13)} ms` +
      `${(slow / fast).toFixed(0).padStart(7)}x`,
  );
}

console.log(`\nper scan, 3 hashes: ${before.toFixed(2)} ms before → ${after.toFixed(2)} ms after`);
console.log('free-plan CPU budget: 10 ms per request');
console.log(
  after < 10
    ? `   → fits with ~${(10 - after).toFixed(1)} ms left for JSON, ABI decoding and the rest`
    : '   → still over budget; needs Workers Paid',
);
