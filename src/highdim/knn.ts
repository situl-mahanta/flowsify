// SPDX-License-Identifier: AGPL-3.0-only
// Exact (n <= 20k) and approximate (RP-forest + NN-Descent, n > 20k) k-nearest-neighbour search.
// Returns flat Int32Array indices and Float32Array distances (n * k, excluding self).
import { rowDistance } from './prep';
import { createRng, seededSampleIndices } from './rng';
import { checkHighDimAbort, type DistanceMetric, type ProgressCallback } from './types';

export const EXACT_KNN_THRESHOLD = 20_000;

export interface KnnResult {
  /** n * k neighbour indices (row i at i*k .. i*k + k - 1, sorted ascending by distance). */
  indices: Int32Array;
  /** n * k distances aligned with indices. */
  distances: Float32Array;
  k: number;
  n: number;
  approximate: boolean;
  /** Measured recall against exact search on up to 1k sampled points (set when approximate=true). */
  measuredRecall?: number;
}

export interface KnnOptions {
  metric?: DistanceMetric;
  seed?: number;
  /** Force exact or approximate (primarily for testing). */
  forceMode?: 'exact' | 'approx';
  /** Number of random-projection trees for initialization (default auto). */
  nTrees?: number;
  /** Max NN-Descent iterations (default 10). */
  maxIters?: number;
  /** Verify recall on this many points when approximate (default 1000, 0 to skip). */
  recallSampleSize?: number;
  progress?: ProgressCallback;
  signal?: AbortSignal;
}

/** Insert (idx, dist) into sorted ascending buffer of length k (keeping k smallest unique indices). */
function insertSorted(
  indices: Int32Array,
  dists: Float32Array,
  base: number,
  k: number,
  idx: number,
  dist: number,
): boolean {
  if (dist >= dists[base + k - 1]) return false;
  for (let m = 0; m < k; m++) {
    if (indices[base + m] === idx) return false;
  }
  let pos = k - 1;
  while (pos > 0 && dist < dists[base + pos - 1]) {
    dists[base + pos] = dists[base + pos - 1];
    indices[base + pos] = indices[base + pos - 1];
    pos--;
  }
  dists[base + pos] = dist;
  indices[base + pos] = idx;
  return true;
}

/** Compute exact kNN for a subset of query indices `queries` against all `n` rows of X. */
export function exactKnnSubset(
  X: Float32Array,
  n: number,
  p: number,
  k: number,
  queries: Int32Array,
  metric: DistanceMetric = 'euclidean',
  signal?: AbortSignal,
): { indices: Int32Array; distances: Float32Array } {
  const qCount = queries.length;
  const indices = new Int32Array(qCount * k);
  const distances = new Float32Array(qCount * k);
  indices.fill(-1);
  distances.fill(Infinity);

  // Precompute norms for fast cosine if needed
  let norms: Float32Array | null = null;
  if (metric === 'cosine') {
    norms = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const off = i * p;
      for (let d = 0; d < p; d++) {
        const v = X[off + d];
        s += v * v;
      }
      norms[i] = Math.sqrt(s);
    }
  }

  for (let qi = 0; qi < qCount; qi++) {
    if ((qi & 63) === 0) checkHighDimAbort(signal);
    const i = queries[qi];
    const aOff = i * p;
    const base = qi * k;
    let worst = Infinity;

    if (metric === 'euclidean') {
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const bOff = j * p;
        let sq = 0;
        for (let d = 0; d < p; d++) {
          const diff = X[aOff + d] - X[bOff + d];
          sq += diff * diff;
          if (sq >= worst) break;
        }
        if (sq < worst) {
          insertSorted(indices, distances, base, k, j, sq);
          worst = distances[base + k - 1];
        }
      }
      for (let m = 0; m < k; m++) {
        const v = distances[base + m];
        distances[base + m] = Number.isFinite(v) ? Math.sqrt(v) : Infinity;
      }
    } else if (metric === 'cosine' && norms) {
      const na = norms[i];
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const bOff = j * p;
        const denom = na * norms[j];
        let dist = 1;
        if (denom > 1e-12) {
          let dot = 0;
          for (let d = 0; d < p; d++) dot += X[aOff + d] * X[bOff + d];
          dist = 1 - Math.max(-1, Math.min(1, dot / denom));
        }
        if (dist < worst) {
          insertSorted(indices, distances, base, k, j, dist);
          worst = distances[base + k - 1];
        }
      }
    } else {
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const dist = rowDistance(X, aOff, j * p, p, metric);
        if (dist < worst) {
          insertSorted(indices, distances, base, k, j, dist);
          worst = distances[base + k - 1];
        }
      }
    }
  }
  return { indices, distances };
}

/** Measure recall of approximate kNN against exact search on up to `sampleSize` randomly sampled points. */
export function measureKnnRecall(
  X: Float32Array,
  n: number,
  p: number,
  approxIndices: Int32Array,
  k: number,
  metric: DistanceMetric,
  seed: number,
  sampleSize = 1000,
  signal?: AbortSignal,
): number {
  const m = Math.min(n, sampleSize);
  if (m <= 0 || k <= 0) return 1;
  const queries = seededSampleIndices(n, m, seed ^ 0x51a7b3, true);
  const exact = exactKnnSubset(X, n, p, k, queries, metric, signal);
  let hits = 0;
  let total = 0;
  for (let qi = 0; qi < m; qi++) {
    const row = queries[qi];
    const exBase = qi * k;
    const apBase = row * k;
    // Allow boundary tie tolerance via distance comparison when exact sets match
    const exSet = new Set<number>();
    for (let j = 0; j < k; j++) {
      const id = exact.indices[exBase + j];
      if (id >= 0) exSet.add(id);
    }
    const maxExactDist = exact.distances[exBase + k - 1] * 1.0001 + 1e-6;
    for (let j = 0; j < k; j++) {
      const apId = approxIndices[apBase + j];
      if (apId < 0) continue;
      if (exSet.has(apId)) {
        hits++;
      } else {
        // Tie at exact k-th distance still counts as exact neighbour
        const d = rowDistance(X, row * p, apId * p, p, metric);
        if (d <= maxExactDist) hits++;
      }
    }
    total += exSet.size;
  }
  return total > 0 ? hits / total : 1;
}

/** Build one random-projection tree by recursively splitting along the hyperplane between two random points. */
function rpTreeLeaves(
  X: Float32Array,
  p: number,
  ids: Int32Array,
  leafSize: number,
  rng: ReturnType<typeof createRng>,
  leaves: Int32Array[],
  metric: DistanceMetric,
) {
  const stack: Int32Array[] = [ids];
  const dir = new Float32Array(p);
  while (stack.length) {
    const cur = stack.pop()!;
    const m = cur.length;
    if (m <= leafSize) {
      leaves.push(cur);
      continue;
    }
    // Pick two distinct random pivot points
    const ia = cur[rng.nextInt(m)];
    let ib = cur[rng.nextInt(m)];
    for (let tries = 0; tries < 5 && ib === ia; tries++) ib = cur[rng.nextInt(m)];
    if (ia === ib) {
      leaves.push(cur);
      continue;
    }
    const aOff = ia * p;
    const bOff = ib * p;
    let normSq = 0;
    let offset = 0;
    if (metric === 'cosine') {
      let na = 0;
      let nb = 0;
      for (let d = 0; d < p; d++) {
        na += X[aOff + d] * X[aOff + d];
        nb += X[bOff + d] * X[bOff + d];
      }
      const invA = na > 1e-12 ? 1 / Math.sqrt(na) : 1;
      const invB = nb > 1e-12 ? 1 / Math.sqrt(nb) : 1;
      for (let d = 0; d < p; d++) {
        const w = X[aOff + d] * invA - X[bOff + d] * invB;
        dir[d] = w;
        normSq += w * w;
      }
      offset = 0;
    } else {
      for (let d = 0; d < p; d++) {
        const va = X[aOff + d];
        const vb = X[bOff + d];
        const w = va - vb;
        dir[d] = w;
        normSq += w * w;
        offset += w * 0.5 * (va + vb);
      }
    }
    if (normSq <= 1e-12) {
      leaves.push(cur);
      continue;
    }
    // Partition into left / right
    let leftCount = 0;
    const side = new Uint8Array(m);
    for (let idx = 0; idx < m; idx++) {
      const off = cur[idx] * p;
      let dot = 0;
      for (let d = 0; d < p; d++) dot += X[off + d] * dir[d];
      if (dot <= offset) {
        side[idx] = 1;
        leftCount++;
      }
    }
    if (leftCount === 0 || leftCount === m) {
      // Degenerate split: halve arbitrarily so tree terminates
      const half = m >> 1;
      stack.push(cur.subarray(0, half), cur.subarray(half));
      continue;
    }
    const left = new Int32Array(leftCount);
    const right = new Int32Array(m - leftCount);
    let li = 0;
    let ri = 0;
    for (let idx = 0; idx < m; idx++) {
      if (side[idx]) left[li++] = cur[idx];
      else right[ri++] = cur[idx];
    }
    stack.push(left, right);
  }
}

/**
 * Find k nearest neighbours for all `n` rows in row-major matrix X (n × p).
 * Uses exact brute force for n <= 20,000, and seeded RP-forest + NN-Descent for larger n.
 */
export function findKnn(X: Float32Array, n: number, p: number, kIn: number, opts: KnnOptions = {}): KnnResult {
  const metric = opts.metric ?? 'euclidean';
  const seed = opts.seed ?? 42;
  const k = Math.max(1, Math.min(kIn, n - 1));
  if (n <= 1) {
    return { indices: new Int32Array(0), distances: new Float32Array(0), k: 0, n, approximate: false };
  }

  const useApprox = opts.forceMode === 'approx' || (opts.forceMode !== 'exact' && n > EXACT_KNN_THRESHOLD);

  if (!useApprox) {
    const indices = new Int32Array(n * k);
    const distances = new Float32Array(n * k);
    indices.fill(-1);
    distances.fill(Infinity);

    let norms: Float32Array | null = null;
    if (metric === 'cosine') {
      norms = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        const off = i * p;
        for (let d = 0; d < p; d++) s += X[off + d] * X[off + d];
        norms[i] = Math.sqrt(s);
      }
    }

    const reportEvery = Math.max(128, Math.floor(n / 40));
    for (let i = 0; i < n; i++) {
      if ((i & 63) === 0) checkHighDimAbort(opts.signal);
      if (opts.progress && i % reportEvery === 0) {
        opts.progress({ pct: Math.round((i / n) * 100), stage: `Exact kNN (${i.toLocaleString()} / ${n.toLocaleString()})` });
      }
      const aOff = i * p;
      const base = i * k;
      let worst = Infinity;

      if (metric === 'euclidean') {
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const bOff = j * p;
          let sq = 0;
          for (let d = 0; d < p; d++) {
            const diff = X[aOff + d] - X[bOff + d];
            sq += diff * diff;
            if (sq >= worst) break;
          }
          if (sq < worst) {
            insertSorted(indices, distances, base, k, j, sq);
            worst = distances[base + k - 1];
          }
        }
        for (let m = 0; m < k; m++) {
          const v = distances[base + m];
          distances[base + m] = Number.isFinite(v) ? Math.sqrt(v) : Infinity;
        }
      } else if (metric === 'cosine' && norms) {
        const na = norms[i];
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const bOff = j * p;
          const denom = na * norms[j];
          let dist = 1;
          if (denom > 1e-12) {
            let dot = 0;
            for (let d = 0; d < p; d++) dot += X[aOff + d] * X[bOff + d];
            dist = 1 - Math.max(-1, Math.min(1, dot / denom));
          }
          if (dist < worst) {
            insertSorted(indices, distances, base, k, j, dist);
            worst = distances[base + k - 1];
          }
        }
      } else {
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const dist = rowDistance(X, aOff, j * p, p, metric);
          if (dist < worst) {
            insertSorted(indices, distances, base, k, j, dist);
            worst = distances[base + k - 1];
          }
        }
      }
    }
    return { indices, distances, k, n, approximate: false };
  }

  // ---- Approximate kNN: RP-forest initialization + NN-Descent refinement ----
  const rng = createRng(seed);
  const indices = new Int32Array(n * k);
  const distances = new Float32Array(n * k);
  const isNew = new Uint8Array(n * k);
  indices.fill(-1);
  distances.fill(Infinity);
  isNew.fill(1);

  const distBetween = (a: number, b: number): number => {
    if (metric === 'euclidean') {
      const aOff = a * p;
      const bOff = b * p;
      let sq = 0;
      for (let d = 0; d < p; d++) {
        const diff = X[aOff + d] - X[bOff + d];
        sq += diff * diff;
      }
      return sq; // store squared Euclidean during search, sqrt once at end
    }
    return rowDistance(X, a * p, b * p, p, metric);
  };

  const insertWithFlag = (row: number, cand: number, d: number): boolean => {
    const base = row * k;
    if (d >= distances[base + k - 1]) return false;
    for (let m = 0; m < k; m++) if (indices[base + m] === cand) return false;
    let pos = k - 1;
    while (pos > 0 && d < distances[base + pos - 1]) {
      distances[base + pos] = distances[base + pos - 1];
      indices[base + pos] = indices[base + pos - 1];
      isNew[base + pos] = isNew[base + pos - 1];
      pos--;
    }
    distances[base + pos] = d;
    indices[base + pos] = cand;
    isNew[base + pos] = 1;
    return true;
  };

  // 1. RP-Forest initialization
  const nTrees = opts.nTrees ?? Math.max(6, Math.min(16, Math.round(5 + Math.pow(n, 0.2))));
  const leafSize = Math.max(k + 8, Math.min(64, k * 2));
  const allIds = new Int32Array(n);
  for (let i = 0; i < n; i++) allIds[i] = i;

  for (let t = 0; t < nTrees; t++) {
    checkHighDimAbort(opts.signal);
    opts.progress?.({
      pct: Math.round(((t + 1) / (nTrees + 10)) * 35),
      stage: `Building RP-tree ${t + 1}/${nTrees}`,
    });
    const leaves: Int32Array[] = [];
    rpTreeLeaves(X, p, allIds, leafSize, rng, leaves, metric);
    for (let li = 0; li < leaves.length; li++) {
      const leaf = leaves[li];
      const lm = leaf.length;
      for (let a = 0; a < lm; a++) {
        const u = leaf[a];
        for (let b = a + 1; b < lm; b++) {
          const v = leaf[b];
          const d = distBetween(u, v);
          insertWithFlag(u, v, d);
          insertWithFlag(v, u, d);
        }
      }
    }
  }

  // Ensure every node has k valid neighbours via random fill if needed
  for (let i = 0; i < n; i++) {
    const base = i * k;
    let tries = 0;
    while (indices[base + k - 1] < 0 && tries < k * 4) {
      tries++;
      const j = rng.nextInt(n);
      if (j === i) continue;
      insertWithFlag(i, j, distBetween(i, j));
    }
  }

  // 2. NN-Descent refinement (Dong et al., WWW 2011)
  const maxIters = opts.maxIters ?? 10;
  const maxCand = Math.min(60, Math.max(k, 24));
  const deltaStop = Math.max(1, Math.floor(0.001 * n * k));

  const newLists: number[][] = Array.from({ length: n }, () => []);
  const oldLists: number[][] = Array.from({ length: n }, () => []);

  for (let it = 0; it < maxIters; it++) {
    checkHighDimAbort(opts.signal);
    opts.progress?.({
      pct: 35 + Math.round(((it + 1) / maxIters) * 55),
      stage: `NN-Descent refinement (${it + 1}/${maxIters})`,
    });

    for (let i = 0; i < n; i++) {
      newLists[i].length = 0;
      oldLists[i].length = 0;
    }

    // Collect forward + reverse neighbours split into new vs old
    for (let i = 0; i < n; i++) {
      const base = i * k;
      for (let m = 0; m < k; m++) {
        const j = indices[base + m];
        if (j < 0) continue;
        if (isNew[base + m]) {
          if (newLists[i].length < maxCand) newLists[i].push(j);
          if (newLists[j].length < maxCand) newLists[j].push(i);
          isNew[base + m] = 0;
        } else {
          if (oldLists[i].length < maxCand) oldLists[i].push(j);
          if (oldLists[j].length < maxCand) oldLists[j].push(i);
        }
      }
    }

    let updates = 0;
    for (let i = 0; i < n; i++) {
      if ((i & 511) === 0) checkHighDimAbort(opts.signal);
      const nl = newLists[i];
      const ol = oldLists[i];
      const nn = nl.length;
      const on = ol.length;
      for (let a = 0; a < nn; a++) {
        const u = nl[a];
        // new-new pairs
        for (let b = a + 1; b < nn; b++) {
          const v = nl[b];
          if (u === v) continue;
          const d = distBetween(u, v);
          if (insertWithFlag(u, v, d)) updates++;
          if (insertWithFlag(v, u, d)) updates++;
        }
        // new-old pairs
        for (let b = 0; b < on; b++) {
          const v = ol[b];
          if (u === v) continue;
          const d = distBetween(u, v);
          if (insertWithFlag(u, v, d)) updates++;
          if (insertWithFlag(v, u, d)) updates++;
        }
      }
    }

    if (updates <= deltaStop) break;
  }

  // Convert squared Euclidean distances back to true Euclidean distances
  if (metric === 'euclidean') {
    for (let i = 0; i < distances.length; i++) {
      const v = distances[i];
      distances[i] = Number.isFinite(v) ? Math.sqrt(v) : Infinity;
    }
  }

  let measuredRecall: number | undefined;
  const recallSample = opts.recallSampleSize ?? 1000;
  if (recallSample > 0) {
    opts.progress?.({ pct: 95, stage: 'Verifying kNN recall' });
    measuredRecall = measureKnnRecall(X, n, p, indices, k, metric, seed, recallSample, opts.signal);
  }

  return { indices, distances, k, n, approximate: true, measuredRecall };
}
