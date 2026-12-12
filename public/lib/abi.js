// GENERATED FILE — source: src/lib/abi.js. Edit the source and run `npm run sync:web`.

/**
 * Just enough ABI encoding/decoding for the calls this dashboard makes.
 * Static words (address, uintN, bool, bytes32) plus dynamic `string`/`bytes`.
 * Deliberately dependency-free so it also runs in a Worker.
 */

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_HASH = '0x' + '00'.repeat(32);

export function strip0x(value) {
  return value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
}

export function isHex(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value);
}

export function pad32(hexNoPrefix) {
  return hexNoPrefix.padStart(64, '0');
}

/** Left-pad an address or hex quantity into a 32-byte word. */
export function encodeWord(value) {
  if (typeof value === 'bigint') return pad32(value.toString(16));
  if (typeof value === 'number') return pad32(BigInt(value).toString(16));
  if (typeof value === 'string') {
    if (isHex(value)) return pad32(strip0x(value).toLowerCase());
    return pad32(BigInt(value).toString(16));
  }
  throw new TypeError('encodeWord: unsupported value ' + typeof value);
}

/** Encode an address argument (left-padded to 32 bytes). */
export function encodeAddress(address) {
  if (!isHex(address) || strip0x(address).length !== 40) {
    throw new TypeError('encodeAddress: bad address ' + address);
  }
  return pad32(strip0x(address).toLowerCase());
}

/** Build calldata from a selector and already-encoded words. */
export function encodeCall(selector, ...words) {
  return selector + words.map((w) => pad32(strip0x(w))).join('');
}

/** Read word `index` from hex payload; returns lowercase hex without 0x. */
function word(hex, index) {
  const start = index * 64;
  const chunk = hex.slice(start, start + 64);
  if (chunk.length !== 64) throw new Error(`abi: payload too short for word ${index}`);
  return chunk.toLowerCase();
}

export function toBigIntWord(wordHex) {
  return wordHex === '' ? 0n : BigInt('0x' + wordHex);
}

export function hexToAddress(wordHex) {
  return '0x' + strip0x(wordHex).slice(24).padStart(40, '0');
}

export function hexToBool(wordHex) {
  return toBigIntWord(wordHex) !== 0n;
}

/** Decode a dynamic string/bytes word pair starting at `index`. */
function decodeDynamic(hex, index) {
  const offset = Number(toBigIntWord(word(hex, index))) * 2; // in hex chars
  const length = Number(toBigIntWord(hex.slice(offset, offset + 64)));
  const start = offset + 64;
  const body = hex.slice(start, start + length * 2);
  return { hex: '0x' + body, text: hexToString(body) };
}

export function hexToString(bodyNoPrefix) {
  let text = '';
  for (let i = 0; i < bodyNoPrefix.length; i += 2) {
    const code = parseInt(bodyNoPrefix.slice(i, i + 2), 16);
    if (code === 0) continue;
    text += String.fromCharCode(code);
  }
  try {
    // Re-decode as UTF-8 so multi-byte symbols survive.
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return new TextDecoder().decode(bytes).replace(/\u0000/g, '');
  } catch {
    return text;
  }
}

/**
 * Decode a return payload given a list of types.
 * Supported: address, bool, uint256 (any uint), bytes32, string, bytes.
 * Returns { values, ok, reason }
 */
export function decode(types, payload) {
  try {
    const hex = strip0x(payload || '');
    if (hex.length < 64) return { ok: false, reason: 'empty return data', values: [] };
    const values = types.map((type, index) => {
      if (type === 'address') return hexToAddress(word(hex, index));
      if (type === 'bool') return hexToBool(word(hex, index));
      if (type === 'bytes32') return '0x' + word(hex, index);
      if (type === 'string' || type === 'bytes') return decodeDynamic(hex, index).text;
      if (/^uint\d*$/.test(type)) return toBigIntWord(word(hex, index)).toString();
      if (/^int\d*$/.test(type)) {
        const raw = toBigIntWord(word(hex, index));
        const bits = BigInt(type.slice(3) || 256);
        const half = 1n << (bits - 1n);
        return (raw >= half ? raw - (1n << bits) : raw).toString();
      }
      throw new TypeError('abi: unsupported type ' + type);
    });
    return { ok: true, values };
  } catch (error) {
    return { ok: false, reason: error.message, values: [] };
  }
}

export function decodeOne(type, payload) {
  const result = decode([type], payload);
  return result.ok ? result.values[0] : undefined;
}

/** Format a base-unit integer string with decimals, without floating point loss. */
export function formatUnits(value, decimals = 18) {
  const negative = value.startsWith('-');
  let digits = (negative ? value.slice(1) : value).padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  let fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  if (fraction.length > 6) fraction = fraction.slice(0, 6);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (negative ? '-' : '') + grouped + (fraction ? '.' + fraction : '');
}

/** Shorten an address for display: 0x1234…abcd */
export function shortAddress(address, lead = 6, tail = 4) {
  if (!address || address.length < lead + tail + 2) return address || '';
  return `${address.slice(0, lead)}…${address.slice(-tail)}`;
}

/**
 * Turn revert data into something readable.
 * Handles the standard Error(string) selector 0x08c379a0.
 */
export function describeRevert(data) {
  if (!data || data === '0x') return 'reverted';
  const hex = strip0x(data);
  if (hex.startsWith('08c379a0')) {
    const decoded = decode(['string'], '0x' + hex.slice(8));
    if (decoded.ok) return `reverted: ${decoded.values[0]}`;
  }
  if (hex.startsWith('4e487b71')) {
    const decoded = decode(['uint256'], '0x' + hex.slice(8));
    if (decoded.ok) return `panic(0x${Number(decoded.values[0]).toString(16)})`;
  }
  return 'reverted: ' + (data.length > 74 ? data.slice(0, 74) + '…' : data);
}
