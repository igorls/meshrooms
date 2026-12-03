/**
 * Fractional Z-Order Indexing (`src/browser/canvas/fractional-z.ts`).
 *
 * Implements `01-model-and-protocol.md` §5.1:
 * - Base-62 string keys (`0-9A-Za-z`), compared strictly with plain `<` / `>` (NEVER `localeCompare`).
 * - Total order among siblings is `(key, id)` so equal keys from concurrent inserts draw identically everywhere.
 * - ~30 bits of jitter (5 base-62 digits ≈ 29.77 bits) appended on single-key generation to avoid collisions.
 * - Keys are capped at 64 characters (`CANVAS_MAX_Z_KEY_CHARS`); `rebalanceSiblingKeys` rewrites a container's
 *   siblings with short, evenly spaced keys.
 *
 * Pure, zero-dependency TypeScript.
 */

import { CANVAS_MAX_Z_KEY_CHARS } from './constants';

/** Strict ASCII-sorted base-62 alphabet (`'0' < '9' < 'A' < 'Z' < 'a' < 'z'`). */
export const BASE62_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = BASE62_DIGITS.length; // 62
const SMALLEST_CHAR = BASE62_DIGITS[0]!; // '0'
const MID_CHAR = BASE62_DIGITS[Math.floor(BASE / 2)]!; // 'V'
const JITTER_CHARS = 5; // 62^5 ≈ 9.16e8 ≈ 29.77 bits

function defaultRng(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0]! / 0x1_0000_0000;
  }
  return Math.random();
}

const BASE62_Z_KEY_RE = /^[0-9A-Za-z]+$/;

/** Returns true iff `k` is a valid non-empty base-62 fractional z-order key within the 64-char cap (`01` §5.1). */
export function isValidZKey(k: unknown): k is string {
  return typeof k === 'string' && k.length > 0 && k.length <= CANVAS_MAX_Z_KEY_CHARS && BASE62_Z_KEY_RE.test(k);
}

function isValidKey(k: string): boolean {
  return isValidZKey(k);
}

/**
 * Computes a deterministic base-62 midpoint string strictly between `a` and `b`
 * (where `a < b` in plain UTF-16/ASCII order, with `null` representing -∞ / +∞).
 */
export function midpoint(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`Invalid fractional key bounds: "${a}" >= "${b}"`);
  }

  if (a === null && b === null) {
    return MID_CHAR;
  }

  if (a === null) {
    // Find a key strictly less than b (and non-empty).
    let i = 0;
    while (i < b!.length && b![i] === SMALLEST_CHAR) i++;
    if (i === b!.length) {
      // b is all '0's (e.g. "0" or "00"): cannot go strictly smaller without negative prefix;
      // fall back to prefixing '0' only when possible, else throw (rebalance needed).
      throw new Error(`Cannot generate fractional key below minimal key "${b}" (rebalance required).`);
    }
    const digit = BASE62_DIGITS.indexOf(b![i]!);
    if (digit > 1) {
      return b!.slice(0, i) + BASE62_DIGITS[Math.floor(digit / 2)]!;
    }
    // digit === 1: take '0' at position i and append MID_CHAR
    return b!.slice(0, i) + SMALLEST_CHAR + MID_CHAR;
  }

  if (b === null) {
    // Find a key strictly greater than a.
    const first = BASE62_DIGITS.indexOf(a[0]!);
    if (first < BASE - 1) {
      const next = Math.min(BASE - 1, first + Math.max(1, Math.floor((BASE - first) / 2)));
      return BASE62_DIGITS[next]!;
    }
    // Walk to find a digit < BASE - 1, or append MID_CHAR.
    let i = 0;
    while (i < a.length && BASE62_DIGITS.indexOf(a[i]!) === BASE - 1) i++;
    if (i === a.length) {
      return a + MID_CHAR;
    }
    const d = BASE62_DIGITS.indexOf(a[i]!);
    return a.slice(0, i) + BASE62_DIGITS[Math.ceil((d + BASE - 1) / 2)]!;
  }

  // Both a and b are non-null and a < b.
  let prefix = '';
  let i = 0;
  while (true) {
    const da = i < a.length ? BASE62_DIGITS.indexOf(a[i]!) : 0;
    const db = i < b.length ? BASE62_DIGITS.indexOf(b[i]!) : BASE;
    if (da === db) {
      prefix += BASE62_DIGITS[da]!;
      i++;
      continue;
    }
    if (db - da > 1) {
      const mid = Math.floor((da + db) / 2);
      const candidate = prefix + BASE62_DIGITS[mid]!;
      if (candidate > a && candidate < b) return candidate;
    }
    // Adjacent digits: keep a's digit (or '0' if past end of a) and step deeper.
    prefix += BASE62_DIGITS[da]!;
    i++;
    // Now b's remaining suffix is effectively +∞ because prefix is strictly less than b[0..i].
    while (true) {
      const nextDa = i < a.length ? BASE62_DIGITS.indexOf(a[i]!) : 0;
      if (nextDa < BASE - 1) {
        const mid = Math.ceil((nextDa + BASE) / 2);
        const candidate = prefix + BASE62_DIGITS[Math.min(BASE - 1, mid)]!;
        if (candidate > a && candidate < b) return candidate;
      }
      prefix += BASE62_DIGITS[nextDa]!;
      i++;
      if (prefix.length > CANVAS_MAX_Z_KEY_CHARS + 8) {
        throw new Error('Fractional key precision exceeded (rebalance required).');
      }
    }
  }
}

function randomJitter(rng: () => number, chars = JITTER_CHARS): string {
  let out = '';
  for (let i = 0; i < chars; i++) {
    // Avoid trailing '0' on the final character so keys stay canonical and always allow midpoints below.
    const idx = Math.floor(rng() * (BASE - 1)) + 1;
    out += BASE62_DIGITS[Math.min(BASE - 1, Math.max(1, idx))]!;
  }
  return out;
}

/**
 * Generates a base-62 fractional z-order key strictly between `a` and `b`
 * with ~30 bits of random jitter (when room permits within the 64-char cap).
 * If `a === b` (equal keys from concurrent inserts), returns a deterministic-bounds key
 * just after `a` or throws if `a > b`.
 */
export function generateKeyBetween(
  a: string | null,
  b: string | null,
  options?: { rng?: () => number; jitter?: boolean },
): string {
  if (a !== null && !isValidKey(a)) {
    throw new Error(`Invalid lower z-key: "${a}"`);
  }
  if (b !== null && !isValidKey(b)) {
    throw new Error(`Invalid upper z-key: "${b}"`);
  }

  let base: string;
  if (a !== null && b !== null && a === b) {
    // Concurrent equal keys: append jitter to `a` if within cap, else caller must rebalance.
    const rng = options?.rng ?? defaultRng;
    const candidate = (a + randomJitter(rng, Math.min(JITTER_CHARS, Math.max(1, CANVAS_MAX_Z_KEY_CHARS - a.length)))).slice(
      0,
      CANVAS_MAX_Z_KEY_CHARS,
    );
    return candidate;
  }

  base = midpoint(a, b);
  const useJitter = options?.jitter !== false;
  if (useJitter && base.length + JITTER_CHARS <= CANVAS_MAX_Z_KEY_CHARS) {
    const rng = options?.rng ?? defaultRng;
    const withJitter = base + randomJitter(rng);
    if ((a === null || withJitter > a) && (b === null || withJitter < b)) {
      return withJitter;
    }
  }
  return base.slice(0, CANVAS_MAX_Z_KEY_CHARS);
}

/**
 * Generates `n` strictly ascending keys between `a` and `b` using recursive midpoint subdivision.
 */
export function generateNKeysBetween(
  a: string | null,
  b: string | null,
  n: number,
  options?: { rng?: () => number; jitter?: boolean },
): string[] {
  if (n <= 0) return [];
  if (n === 1) return [generateKeyBetween(a, b, options)];
  const midIdx = Math.floor(n / 2);
  const mid = midpoint(a, b);
  const left = generateNKeysBetween(a, mid, midIdx, { ...options, jitter: false });
  const right = generateNKeysBetween(mid, b, n - midIdx - 1, { ...options, jitter: false });
  return [...left, mid, ...right];
}

/** Total deterministic stack order comparator (`(key, id)` with plain `<`, never `localeCompare`). */
export function compareZOrder(a: { key: string; id: string }, b: { key: string; id: string }): number {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** True when a z-key has reached the cap and siblings should be rebalanced (`01` §5.1). */
export function needsZRebalance(key: string): boolean {
  return key.length >= CANVAS_MAX_Z_KEY_CHARS - 4;
}

/**
 * Produces short, evenly spaced base-62 keys for an ordered list of sibling IDs (`01` §5.1).
 * Uses fixed-width base-62 encoding prefixed with `'V'` so all keys sort strictly ascending and stay ≤ 6 chars.
 */
export function rebalanceSiblingKeys(orderedIds: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  const count = orderedIds.length;
  if (count === 0) return result;
  // Choose width so 62^width >= (count + 2) * 4 for generous gaps between rebalanced siblings.
  let width = 2;
  while (Math.pow(BASE, width) < (count + 2) * 8 && width < 6) width++;
  const totalSlots = Math.pow(BASE, width) - 2;
  const step = Math.max(1, Math.floor(totalSlots / (count + 1)));

  for (let i = 0; i < count; i++) {
    let val = (i + 1) * step;
    let digits = '';
    for (let d = 0; d < width; d++) {
      digits = BASE62_DIGITS[val % BASE]! + digits;
      val = Math.floor(val / BASE);
    }
    result.set(orderedIds[i]!, 'M' + digits);
  }
  return result;
}
