// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic seeded PRNG (SplitMix32 -> Xoshiro128**) and seeded Fisher-Yates sampling.
// Same seed always yields identical sequences across platforms and JS engines.

export interface SeededRng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform 32-bit unsigned integer. */
  nextUint32(): number;
  /** Uniform integer in [0, maxExclusive). */
  nextInt(maxExclusive: number): number;
  /** Standard normal N(0, 1) via Box-Muller transform. */
  nextGaussian(): number;
}

function splitmix32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97);
    return (t ^ (t >>> 15)) >>> 0;
  };
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/** Create a deterministic Xoshiro128** PRNG from an integer seed. */
export function createRng(seed: number): SeededRng {
  const sm = splitmix32(Number.isFinite(seed) ? Math.trunc(seed) : 42);
  let s0 = sm();
  let s1 = sm();
  let s2 = sm();
  let s3 = sm();
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;

  let hasSpare = false;
  let spare = 0;

  const nextUint32 = (): number => {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ t) >>> 0;
    s3 = rotl(s3, 11);
    return result;
  };

  const next = (): number => nextUint32() / 4294967296;

  const nextInt = (maxExclusive: number): number => {
    if (!(maxExclusive > 1)) return 0;
    return Math.floor(next() * maxExclusive);
  };

  const nextGaussian = (): number => {
    if (hasSpare) {
      hasSpare = false;
      return spare;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = next();
    v = next();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    const z0 = mag * Math.cos(2.0 * Math.PI * v);
    spare = mag * Math.sin(2.0 * Math.PI * v);
    hasSpare = true;
    return z0;
  };

  return { next, nextUint32, nextInt, nextGaussian };
}

/**
 * Choose `m` distinct indices uniformly from `0..n-1` without replacement via seeded partial Fisher-Yates.
 * Uses O(m) sparse map when m << n to avoid allocating an O(n) index array for large datasets.
 */
export function seededSampleIndices(n: number, m: number, seed: number, sortAscending = true): Int32Array {
  const count = Math.max(0, Math.min(n, Math.floor(m)));
  if (count === 0) return new Int32Array(0);
  if (count === n) {
    const all = new Int32Array(n);
    for (let i = 0; i < n; i++) all[i] = i;
    return all;
  }
  const rng = createRng(seed);
  const out = new Int32Array(count);

  if (count * 4 < n) {
    // Sparse Fisher-Yates: O(count) memory and time
    const swapped = new Map<number, number>();
    for (let i = 0; i < count; i++) {
      const j = i + rng.nextInt(n - i);
      const vj = swapped.get(j) ?? j;
      const vi = swapped.get(i) ?? i;
      out[i] = vj;
      swapped.set(j, vi);
    }
  } else {
    const pool = new Int32Array(n);
    for (let i = 0; i < n; i++) pool[i] = i;
    for (let i = 0; i < count; i++) {
      const j = i + rng.nextInt(n - i);
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
      out[i] = pool[i];
    }
  }

  if (sortAscending) out.sort();
  return out;
}
