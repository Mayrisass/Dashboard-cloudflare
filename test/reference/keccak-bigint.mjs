/**
 * Minimal Keccak-256 (original Keccak padding, as used by Ethereum).
 *
 * Tiny enough to run inside a Cloudflare Worker with no dependencies, and it is
 * the piece that lets the dashboard derive function selectors / event topics /
 * storage slots on its own instead of trusting a hardcoded table.
 *
 * Verified in test/test.mjs against known vectors, including the two slots
 * asserted by the contract itself:
 *   keccak256("org.zeppelinos.proxy.implementation") = 0x7050c9e0...d3f8c3
 *   keccak256("org.zeppelinos.proxy.admin")          = 0x10d6a54a...f9390b
 */

const MASK64 = (1n << 64n) - 1n;

const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rotate a 64-bit lane left by n bits (n in [0,64)). */
function rotl(value, n) {
  if (n === 0n) return value;
  const s = BigInt(n);
  return ((value << s) | (value >> (64n - s))) & MASK64;
}

/** Keccak-f[1600] permutation over 25 lanes, in place. */
function keccakF(lanes) {
  for (let round = 0; round < 24; round++) {
    // theta
    const C = new Array(5);
    for (let x = 0; x < 5; x++) {
      C[x] = lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) {
        lanes[y + x] = (lanes[y + x] ^ D) & MASK64;
      }
    }

    // rho + pi
    let x = 1;
    let y = 0;
    let current = lanes[1];
    for (let t = 0; t < 24; t++) {
      const rot = BigInt(((t + 1) * (t + 2) / 2) % 64);
      const nx = y;
      const ny = (2 * x + 3 * y) % 5;
      const next = lanes[nx + 5 * ny];
      lanes[nx + 5 * ny] = rotl(current, rot);
      current = next;
      x = nx;
      y = ny;
    }

    // chi
    for (let row = 0; row < 25; row += 5) {
      const a0 = lanes[row];
      const a1 = lanes[row + 1];
      const a2 = lanes[row + 2];
      const a3 = lanes[row + 3];
      const a4 = lanes[row + 4];
      lanes[row] = (a0 ^ (~a1 & MASK64 & a2)) & MASK64;
      lanes[row + 1] = (a1 ^ (~a2 & MASK64 & a3)) & MASK64;
      lanes[row + 2] = (a2 ^ (~a3 & MASK64 & a4)) & MASK64;
      lanes[row + 3] = (a3 ^ (~a4 & MASK64 & a0)) & MASK64;
      lanes[row + 4] = (a4 ^ (~a0 & MASK64 & a1)) & MASK64;
    }

    // iota
    lanes[0] = (lanes[0] ^ ROUND_CONSTANTS[round]) & MASK64;
  }
  return lanes;
}

const RATE = 136; // bytes, for a 256-bit output

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('keccak256: expected Uint8Array or string');
}

function bytesToHex(bytes) {
  let out = '0x';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** keccak256(bytes|string) -> 0x-prefixed 32-byte hex string. */
export function keccak256BigInt(input) {
  const data = toBytes(input);

  // Keccak padding: 0x01 ... 0x80 (Ethereum), NOT SHA3's 0x06.
  const paddedLength = Math.ceil((data.length + 1) / RATE) * RATE;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[paddedLength - 1] ^= 0x80;

  const lanes = new Array(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) {
        lane = (lane << 8n) | BigInt(padded[offset + i * 8 + b]);
      }
      lanes[i] ^= lane;
    }
    keccakF(lanes);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = lanes[i];
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return bytesToHex(out);
}

/** keccak256 of a UTF-8 string, without the 0x prefix (handy for selectors). */
export function hashNoPrefix(text) {
  return keccak256(text).slice(2);
}

/** 4-byte function selector, e.g. selector("admin()") === "0xf851a440". */
export function selector(signature) {
  return '0x' + hashNoPrefix(signature).slice(0, 8);
}

/**
 * Topic0 for an event, e.g. topic("Upgraded(address)").
 * Event signatures must use canonical types (no spaces around commas).
 */
export function topic(signature) {
  return keccak256(signature);
}

/** Storage slot for a string key, zero-padded to 32 bytes. */
export function slotFor(text) {
  return keccak256(text);
}
