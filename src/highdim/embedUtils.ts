// SPDX-License-Identifier: AGPL-3.0-only
// Shared utilities for low-dimensional embeddings (tSNE, UMAP):
// - PCA initialization (2D / 3D)
// - Subsampled 2D preview buffer builder for live worker progress
// - Nearest-neighbour coordinate inference for unembedded events (k=5 mean)
// - Quantitative embedding quality metrics: Trustworthiness(k) and Silhouette score.
import { jacobiEigenSymmetric } from './pca';
import { rowDistance } from './prep';
import { createRng, seededSampleIndices } from './rng';
import { checkHighDimAbort, type DistanceMetric, type ProgressCallback } from './types';

/**
 * Compute deterministic PCA initialization (top `dims` components) from row-major `X` (n × p).
 * Returns row-major Float64Array(n * dims) scaled so column 0 has standard deviation `targetStd`.
 */
export function pcaInitEmbedding(
  X: Float32Array,
  n: number,
  p: number,
  dims: number,
  targetStd = 1e-4,
): Float64Array {
  const mean = new Float64Array(p);
  for (let i = 0; i < n; i++) {
    const off = i * p;
    for (let j = 0; j < p; j++) mean[j] += X[off + j];
  }
  for (let j = 0; j < p; j++) mean[j] /= Math.max(1, n);

  // Covariance C = (X - mu)^T (X - mu) / (n - 1)
  const C = new Float64Array(p * p);
  const inv = 1 / Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const off = i * p;
    for (let a = 0; a < p; a++) {
      const da = X[off + a] - mean[a];
      const rowOff = a * p;
      for (let b = a; b < p; b++) {
        C[rowOff + b] += da * (X[off + b] - mean[b]);
      }
    }
  }
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      const v = C[a * p + b] * inv;
      C[a * p + b] = v;
      C[b * p + a] = v;
    }
  }

  const { eigenvectors } = jacobiEigenSymmetric(C, p);
  const Y = new Float64Array(n * dims);
  const usedDims = Math.min(dims, p);
  for (let i = 0; i < n; i++) {
    const xOff = i * p;
    const yOff = i * dims;
    for (let d = 0; d < usedDims; d++) {
      let s = 0;
      for (let j = 0; j < p; j++) {
        s += (X[xOff + j] - mean[j]) * eigenvectors[j * p + d];
      }
      Y[yOff + d] = s;
    }
  }

  // Scale to target standard deviation along dim 0 (preserving aspect ratio between PCs)
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = Y[i * dims];
    sumSq += v * v;
  }
  const sd0 = Math.sqrt(sumSq / Math.max(1, n));
  if (sd0 > 1e-12) {
    const scale = targetStd / sd0;
    for (let i = 0; i < Y.length; i++) Y[i] *= scale;
  }
  return Y;
}

/** Build a compact downsampled 2D preview [x0, y0, x1, y1, ...] (<= maxPoints) from row-major Y. */
export function makePreview2d(
  Y: Float64Array | Float32Array,
  n: number,
  dims: number,
  maxPoints = 3500,
): Float32Array {
  const step = Math.max(1, Math.ceil(n / maxPoints));
  const count = Math.ceil(n / step);
  const out = new Float32Array(count * 2);
  let k = 0;
  for (let i = 0; i < n; i += step) {
    out[k++] = Y[i * dims];
    out[k++] = dims > 1 ? Y[i * dims + 1] : 0;
  }
  return out;
}

/**
 * Extend a low-dimensional embedding computed on a reference subset (`refIndices`) to all `nTotal` events
 * by assigning each unembedded event the mean coordinate of its `k` nearest embedded neighbours in feature space.
 *
 * Returns:
 * - `fullCoords`: `dims` arrays of length `nTotal`
 * - `inferredFlag`: `Float32Array(nTotal)` where `0` = directly computed, `1` = NN-inferred.
 */
export function inferUnembeddedByKnn(
  XAll: Float32Array,
  nTotal: number,
  p: number,
  refIndices: Int32Array,
  refEmbedding: Float64Array | Float32Array,
  dims: number,
  opts: {
    k?: number;
    metric?: DistanceMetric;
    seed?: number;
    progress?: ProgressCallback;
    signal?: AbortSignal;
  } = {},
): { fullCoords: Float32Array[]; inferredFlag: Float32Array; nInferred: number } {
  const k = Math.max(1, Math.min(opts.k ?? 5, refIndices.length));
  const metric = opts.metric ?? 'euclidean';
  const nRef = refIndices.length;

  const fullCoords = Array.from({ length: dims }, () => new Float32Array(nTotal));
  const inferredFlag = new Float32Array(nTotal);
  const isRef = new Uint8Array(nTotal);

  for (let r = 0; r < nRef; r++) {
    const idx = refIndices[r];
    isRef[idx] = 1;
    inferredFlag[idx] = 0;
    const base = r * dims;
    for (let d = 0; d < dims; d++) fullCoords[d][idx] = refEmbedding[base + d];
  }

  const queryIndices: number[] = [];
  for (let i = 0; i < nTotal; i++) {
    if (!isRef[i]) queryIndices.push(i);
  }
  if (queryIndices.length === 0) {
    return { fullCoords, inferredFlag, nInferred: 0 };
  }

  // Build compact reference feature matrix (nRef × p)
  const XRef = new Float32Array(nRef * p);
  for (let r = 0; r < nRef; r++) {
    const srcOff = refIndices[r] * p;
    XRef.set(XAll.subarray(srcOff, srcOff + p), r * p);
  }

  // If nRef is large, cap exact candidate set per query using deterministic RP-tree buckets
  // so inferring 500k events against 50k embedded points stays fast in the browser.
  const useRpBuckets = nRef > 8000;
  const rng = createRng((opts.seed ?? 42) + 99173);
  interface RpNode {
    proj?: Float32Array;
    thresh?: number;
    left?: RpNode;
    right?: RpNode;
    leaf?: Int32Array;
  }
  const trees: RpNode[] = [];

  const buildTree = (ids: Int32Array, depth: number): RpNode => {
    if (ids.length <= 128 || depth >= 14) return { leaf: ids };
    // Pick two random points to define separating hyperplane
    const a = ids[rng.nextInt(ids.length)];
    let b = ids[rng.nextInt(ids.length)];
    if (b === a) b = ids[(rng.nextInt(ids.length - 1) + 1) % ids.length];
    const proj = new Float32Array(p);
    let norm = 0;
    const aOff = a * p;
    const bOff = b * p;
    for (let j = 0; j < p; j++) {
      const diff = XRef[aOff + j] - XRef[bOff + j];
      proj[j] = diff;
      norm += diff * diff;
    }
    if (norm < 1e-12) return { leaf: ids };
    const vals = new Float32Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const off = ids[i] * p;
      let s = 0;
      for (let j = 0; j < p; j++) s += XRef[off + j] * proj[j];
      vals[i] = s;
    }
    // Approximate median from 64 samples
    const sampleN = Math.min(64, ids.length);
    const samp: number[] = [];
    for (let i = 0; i < sampleN; i++) samp.push(vals[rng.nextInt(ids.length)]);
    samp.sort((u, v) => u - v);
    const thresh = samp[sampleN >> 1];
    const leftArr: number[] = [];
    const rightArr: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      if (vals[i] <= thresh) leftArr.push(ids[i]);
      else rightArr.push(ids[i]);
    }
    if (leftArr.length === 0 || rightArr.length === 0) return { leaf: ids };
    return {
      proj,
      thresh,
      left: buildTree(Int32Array.from(leftArr), depth + 1),
      right: buildTree(Int32Array.from(rightArr), depth + 1),
    };
  };

  if (useRpBuckets) {
    const allRef = new Int32Array(nRef);
    for (let r = 0; r < nRef; r++) allRef[r] = r;
    const nTrees = 6;
    for (let t = 0; t < nTrees; t++) {
      checkHighDimAbort(opts.signal);
      trees.push(buildTree(allRef, 0));
    }
  }

  const bestIdx = new Int32Array(k);
  const bestDist = new Float32Array(k);
  const seenStamp = useRpBuckets ? new Int32Array(nRef) : null;
  let stamp = 0;

  const evalCandidate = (qOff: number, r: number) => {
    let d: number;
    if (metric === 'euclidean') {
      let s = 0;
      const rOff = r * p;
      for (let j = 0; j < p; j++) {
        const diff = XAll[qOff + j] - XRef[rOff + j];
        s += diff * diff;
      }
      d = s;
    } else {
      // Cross-array cosine / Manhattan
      const rOff = r * p;
      if (metric === 'manhattan') {
        let s = 0;
        for (let j = 0; j < p; j++) s += Math.abs(XAll[qOff + j] - XRef[rOff + j]);
        d = s;
      } else {
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let j = 0; j < p; j++) {
          const va = XAll[qOff + j];
          const vb = XRef[rOff + j];
          dot += va * vb;
          na += va * va;
          nb += vb * vb;
        }
        const denom = Math.sqrt(na * nb);
        d = denom > 1e-12 ? Math.max(0, 1 - dot / denom) : 1;
      }
    }
    if (d >= bestDist[k - 1]) return;
    let pos = k - 1;
    while (pos > 0 && d < bestDist[pos - 1]) {
      bestDist[pos] = bestDist[pos - 1];
      bestIdx[pos] = bestIdx[pos - 1];
      pos--;
    }
    bestDist[pos] = d;
    bestIdx[pos] = r;
  };

  const nQ = queryIndices.length;
  for (let qi = 0; qi < nQ; qi++) {
    if ((qi & 1023) === 0) {
      checkHighDimAbort(opts.signal);
      opts.progress?.({
        pct: 90 + Math.round((qi / nQ) * 9),
        stage: `Inferring unembedded events (${qi.toLocaleString()}/${nQ.toLocaleString()})`,
      });
    }
    const q = queryIndices[qi];
    const qOff = q * p;
    bestDist.fill(Infinity);
    bestIdx.fill(-1);

    if (useRpBuckets && seenStamp) {
      stamp++;
      for (let t = 0; t < trees.length; t++) {
        let node = trees[t];
        while (!node.leaf && node.proj) {
          let s = 0;
          for (let j = 0; j < p; j++) s += XAll[qOff + j] * node.proj[j];
          node = s <= (node.thresh ?? 0) ? node.left! : node.right!;
        }
        const leaf = node.leaf!;
        for (let li = 0; li < leaf.length; li++) {
          const r = leaf[li];
          if (seenStamp[r] === stamp) continue;
          seenStamp[r] = stamp;
          evalCandidate(qOff, r);
        }
      }
    } else {
      for (let r = 0; r < nRef; r++) evalCandidate(qOff, r);
    }

    let valid = 0;
    for (let d = 0; d < dims; d++) fullCoords[d][q] = 0;
    for (let j = 0; j < k; j++) {
      const r = bestIdx[j];
      if (r < 0) continue;
      valid++;
      const base = r * dims;
      for (let d = 0; d < dims; d++) fullCoords[d][q] += refEmbedding[base + d];
    }
    if (valid > 0) {
      const inv = 1 / valid;
      for (let d = 0; d < dims; d++) fullCoords[d][q] *= inv;
    }
    inferredFlag[q] = 1;
  }

  return { fullCoords, inferredFlag, nInferred: nQ };
}

/**
 * Venna & Kaski (2006) Trustworthiness T(k) in [0, 1].
 * Measures how well the k-nearest neighbours in low-D `Y` were also neighbours in high-D `X`.
 */
export function trustworthiness(
  X: Float32Array,
  Y: Float32Array | Float64Array,
  n: number,
  p: number,
  dims: number,
  k = 12,
  metric: DistanceMetric = 'euclidean',
): number {
  if (n <= k + 1) return 1;
  // Subsample to <= 1500 points if very large so evaluation stays O(m^2) fast
  const m = Math.min(n, 1500);
  const sub = m < n ? seededSampleIndices(n, m, 42, true) : null;
  const idxOf = (a: number) => (sub ? sub[a] : a);

  const highD = new Float64Array(m);
  const lowD = new Float64Array(m);
  const orderHigh = new Int32Array(m);
  const orderLow = new Int32Array(m);
  const rankHigh = new Int32Array(m);
  const inHighK = new Uint8Array(m);

  let penalty = 0;
  for (let i = 0; i < m; i++) {
    const oi = idxOf(i);
    const xOffI = oi * p;
    const yOffI = oi * dims;
    for (let j = 0; j < m; j++) {
      orderHigh[j] = j;
      orderLow[j] = j;
      if (i === j) {
        highD[j] = -1;
        lowD[j] = -1;
        continue;
      }
      const oj = idxOf(j);
      highD[j] = rowDistance(X, xOffI, oj * p, p, metric);
      let ds = 0;
      const yOffJ = oj * dims;
      for (let d = 0; d < dims; d++) {
        const diff = Y[yOffI + d] - Y[yOffJ + d];
        ds += diff * diff;
      }
      lowD[j] = ds;
    }
    orderHigh.sort((a, b) => highD[a] - highD[b]);
    orderLow.sort((a, b) => lowD[a] - lowD[b]);

    inHighK.fill(0);
    for (let r = 1; r < m; r++) {
      const pt = orderHigh[r];
      rankHigh[pt] = r;
      if (r <= k) inHighK[pt] = 1;
    }
    for (let r = 1; r <= k; r++) {
      const pt = orderLow[r];
      if (!inHighK[pt]) penalty += rankHigh[pt] - k;
    }
  }

  const denom = m * k * (2 * m - 3 * k - 1);
  if (denom <= 0) return 1;
  return 1 - (2 * penalty) / denom;
}

/**
 * Mean silhouette score in [-1, 1] for an embedding `Y` (n × dims) given integer cluster labels.
 */
export function silhouetteScore(
  Y: Float32Array | Float64Array,
  labels: Int32Array | number[],
  n: number,
  dims: number,
): number {
  if (n < 3) return 0;
  const clusters = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const c = labels[i];
    let arr = clusters.get(c);
    if (!arr) clusters.set(c, (arr = []));
    arr.push(i);
  }
  if (clusters.size < 2) return 0;

  let total = 0;
  for (let i = 0; i < n; i++) {
    const ci = labels[i];
    const offI = i * dims;
    let a = 0;
    let b = Infinity;

    for (const [c, members] of clusters) {
      let sum = 0;
      for (let m = 0; m < members.length; m++) {
        const j = members[m];
        if (j === i) continue;
        const offJ = j * dims;
        let ds = 0;
        for (let d = 0; d < dims; d++) {
          const diff = Y[offI + d] - Y[offJ + d];
          ds += diff * diff;
        }
        sum += Math.sqrt(ds);
      }
      if (c === ci) {
        a = members.length > 1 ? sum / (members.length - 1) : 0;
      } else {
        const meanDist = sum / members.length;
        if (meanDist < b) b = meanDist;
      }
    }
    const denom = Math.max(a, b);
    total += denom > 1e-12 ? (b - a) / denom : 0;
  }
  return total / n;
}
