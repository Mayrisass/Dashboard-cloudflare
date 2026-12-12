// GENERATED FILE — source: src/lib/keccak.js. Edit the source and run `npm run sync:web`.

/**
 * Keccak-256 (original Keccak padding, as used by Ethereum).
 *
 * This is the hot path of every scan: we hash the proxy, the implementation and
 * the admin bytecode, so a 15 KB implementation costs one hash per scan. The
 * first version used BigInt lanes for readability and measured ~12 ms for that
 * one hash — over Cloudflare's entire 10 ms free-plan CPU budget.
 *
 * So lanes are now pairs of 32-bit halves in Int32Arrays, with the rho/pi walk
 * precomputed once. No BigInt in the inner loop.
 *
 * Correctness is not taken on faith: `test/keccak.check.mjs` checks known
 * vectors (including the two slot constants the proxy itself `assert`s) and
 * cross-checks thousands of pseudo-random inputs against the original BigInt
 * implementation, kept at `test/reference/keccak-bigint.mjs`.
 */

/* ------------------------------------------------------------------ constants */

const RC_BIGINT = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// Round constants split into 32-bit halves at load time (24 BigInt ops, once).
const RC_LO = new Int32Array(24);
const RC_HI = new Int32Array(24);
for (let i = 0; i < 24; i++) {
  RC_LO[i] = Number(RC_BIGINT[i] & 0xffffffffn) | 0;
  RC_HI[i] = Number(RC_BIGINT[i] >> 32n) | 0;
}

// Rho + pi as a precomputed walk: step t takes the lane currently held in
// `current`, rotates it by ROT[t] and writes it to DST[t]. Walking the cycle
// this way avoids a 25-entry offset table and the per-iteration modulo work.
const SRC = new Uint8Array(24);
const DST = new Uint8Array(24);
const ROT = new Uint8Array(24);
{
  let x = 1;
  let y = 0;
  for (let t = 0; t < 24; t++) {
    const rot = ((t + 1) * (t + 2)) / 2 % 64;
    const nx = y;
    const ny = (2 * x + 3 * y) % 5;
    SRC[t] = x + 5 * y;
    DST[t] = nx + 5 * ny;
    ROT[t] = rot;
    x = nx;
    y = ny;
  }
}

const RATE = 136; // bytes, for a 256-bit output

// Scratch state, reused across calls. Keccak is synchronous, so there is no
// interleaving to worry about.
const lo = new Int32Array(25);
const hi = new Int32Array(25);
const cLo = new Int32Array(5);
const cHi = new Int32Array(5);

/* ------------------------------------------------------------------ permutation */

function permute() {
  for (let round = 0; round < 24; round++) {
    // theta
    for (let x = 0; x < 5; x++) {
      cLo[x] = lo[x] ^ lo[x + 5] ^ lo[x + 10] ^ lo[x + 15] ^ lo[x + 20];
      cHi[x] = hi[x] ^ hi[x + 5] ^ hi[x + 10] ^ hi[x + 15] ^ hi[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const next = (x + 1) % 5;
      const prev = (x + 4) % 5;
      // C[prev] ^ rotl(C[next], 1)
      const dLo = cLo[prev] ^ ((cLo[next] << 1) | (cHi[next] >>> 31));
      const dHi = cHi[prev] ^ ((cHi[next] << 1) | (cLo[next] >>> 31));
      lo[x] ^= dLo;
      hi[x] ^= dHi;
      lo[x + 5] ^= dLo;
      hi[x + 5] ^= dHi;
      lo[x + 10] ^= dLo;
      hi[x + 10] ^= dHi;
      lo[x + 15] ^= dLo;
      hi[x + 15] ^= dHi;
      lo[x + 20] ^= dLo;
      hi[x + 20] ^= dHi;
    }

    // rho + pi
    let curLo = lo[1];
    let curHi = hi[1];
    for (let t = 0; t < 24; t++) {
      const d = DST[t];
      const savedLo = lo[d];
      const savedHi = hi[d];
      const r = ROT[t];
      let outLo;
      let outHi;
      if (r === 0) {
        outLo = curLo;
        outHi = curHi;
      } else if (r < 32) {
        outLo = (curLo << r) | (curHi >>> (32 - r));
        outHi = (curHi << r) | (curLo >>> (32 - r));
      } else if (r === 32) {
        outLo = curHi;
        outHi = curLo;
      } else {
        const m = r - 32;
        outLo = (curHi << m) | (curLo >>> (32 - m));
        outHi = (curLo << m) | (curHi >>> (32 - m));
      }
      lo[d] = outLo;
      hi[d] = outHi;
      curLo = savedLo;
      curHi = savedHi;
    }

    // chi
    for (let y = 0; y < 25; y += 5) {
      const a0Lo = lo[y];
      const a1Lo = lo[y + 1];
      const a2Lo = lo[y + 2];
      const a3Lo = lo[y + 3];
      const a4Lo = lo[y + 4];
      const a0Hi = hi[y];
      const a1Hi = hi[y + 1];
      const a2Hi = hi[y + 2];
      const a3Hi = hi[y + 3];
      const a4Hi = hi[y + 4];
      lo[y] = a0Lo ^ (~a1Lo & a2Lo);
      hi[y] = a0Hi ^ (~a1Hi & a2Hi);
      lo[y + 1] = a1Lo ^ (~a2Lo & a3Lo);
      hi[y + 1] = a1Hi ^ (~a2Hi & a3Hi);
      lo[y + 2] = a2Lo ^ (~a3Lo & a4Lo);
      hi[y + 2] = a2Hi ^ (~a3Hi & a4Hi);
      lo[y + 3] = a3Lo ^ (~a4Lo & a0Lo);
      hi[y + 3] = a3Hi ^ (~a4Hi & a0Hi);
      lo[y + 4] = a4Lo ^ (~a0Lo & a1Lo);
      hi[y + 4] = a4Hi ^ (~a0Hi & a1Hi);
    }

    // iota
    lo[0] ^= RC_LO[round];
    hi[0] ^= RC_HI[round];
  }
}

/* ------------------------------------------------------------------ hashing */

const HEX = new Array(256);
for (let i = 0; i < 256; i++) HEX[i] = i.toString(16).padStart(2, '0');

const out = new Uint8Array(32);

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('keccak256: expected Uint8Array or string');
}

/** keccak256(bytes|string) -> 0x-prefixed 32-byte hex string. */
export function keccak256(input) {
  const data = toBytes(input);

  // Keccak padding: 0x01 ... 0x80 (Ethereum), NOT SHA3's 0x06.
  const paddedLength = Math.ceil((data.length + 1) / RATE) * RATE;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[paddedLength - 1] ^= 0x80;

  lo.fill(0);
  hi.fill(0);

  for (let offset = 0; offset < padded.length; offset += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      const p = offset + i * 8;
      lo[i] ^=
        padded[p] | (padded[p + 1] << 8) | (padded[p + 2] << 16) | (padded[p + 3] << 24);
      hi[i] ^=
        padded[p + 4] |
        (padded[p + 5] << 8) |
        (padded[p + 6] << 16) |
        (padded[p + 7] << 24);
    }
    permute();
  }

  for (let i = 0; i < 4; i++) {
    const l = lo[i] >>> 0;
    const h = hi[i] >>> 0;
    out[i * 8] = l & 0xff;
    out[i * 8 + 1] = (l >>> 8) & 0xff;
    out[i * 8 + 2] = (l >>> 16) & 0xff;
    out[i * 8 + 3] = (l >>> 24) & 0xff;
    out[i * 8 + 4] = h & 0xff;
    out[i * 8 + 5] = (h >>> 8) & 0xff;
    out[i * 8 + 6] = (h >>> 16) & 0xff;
    out[i * 8 + 7] = (h >>> 24) & 0xff;
  }

  let hex = '0x';
  for (let i = 0; i < 32; i++) hex += HEX[out[i]];
  return hex;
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
