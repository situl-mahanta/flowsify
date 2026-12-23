// SPDX-License-Identifier: AGPL-3.0-only
// Uniform Manifold Approximation and Projection (UMAP) — pure browser TypeScript implementation.
// Includes smooth kNN fuzzy simplicial set construction, Levenberg-Marquardt (a, b) curve fitting,
// normalized-Laplacian spectral initialization (with deterministic PCA/random fallback on disconnected graphs),
// negative-sampling cross-entropy SGD, live 2D previews, and k=5 NN inference for unembedded events.
//
// Reference: McInnes, Healy & Melville (2018) arXiv:1802.03426
import { inferUnembeddedByKnn, makePreview2d, pcaInitEmbedding } from './embedUtils';
import { findKnn } from './knn';
import { jacobiEigenSymmetric } from './pca';
import { prepareMatrix } from './prep';
import { createRng, seededSampleIndices } from './rng';
import {
  checkHighDimAbort,
  type DerivedChannelOutput,
  type DerivedResult,
  type HighDimAlgorithm,
  type HighDimInput,
  type ProgressCallback,
  type UmapSummary,
} from './types';

export interface UmapParams extends Record<string, unknown> {
  /** Number of nearest neighbours (default 15, range 2–200). */
  nNeighbors: number;
  /** Minimum distance between embedded points (default 0.1, range 0–0.99). */
  minDist: number;
  /** Effective scale of embedded points (default 1.0, range 0.1–10). */
  spread: number;
  /** Optimization epochs; 'auto' uses 200 for n > 10,000 else 500. */
  epochs: 'auto' | number;
  /** Negative samples per positive edge update (default 5). */
  negativeSampleRate: number;
  /** Initial SGD learning rate (default 1.0). */
  learningRate: number;
  /** Output dimensions: 2 or 3 (default 2). */
  dims: 2 | 3;
  /** Initialization: 'spectral' (default, falls back to PCA/random if disconnected), 'pca', or 'random'. */
  init: 'spectral' | 'pca' | 'random';
  /** Cap on directly embedded events before automatic downsampling (default 100,000). */
  maxEvents: number;
  /** If downsampled due to maxEvents, infer remaining events via k=5 NN mean (default true). */
  inferUnembedded: boolean;
  /** Channel prefix (default 'UMAP' -> UMAP1, UMAP2 [, UMAP3]). */
  prefix: string;
  /** Deterministic PRNG seed (default 42). */
  seed: number;
}

export const DEFAULT_UMAP_PARAMS: UmapParams = {
  nNeighbors: 15,
  minDist: 0.1,
  spread: 1.0,
  epochs: 'auto',
  negativeSampleRate: 5,
  learningRate: 1.0,
  dims: 2,
  init: 'spectral',
  maxEvents: 100_000,
  inferUnembedded: true,
  prefix: 'UMAP',
  seed: 42,
};

/**
 * Fit curve parameters (a, b) for phi(d) = 1 / (1 + a * d^(2b)) against the piecewise UMAP target:
 *   psi(d) = 1 if d <= minDist else exp(-(d - minDist) / spread)
 * on 300 evenly spaced points in [0, 3 * spread] via Levenberg-Marquardt nonlinear least squares.
 */
export function findAbParams(spread: number, minDist: number): { a: number; b: number } {
  const sp = Math.max(1e-3, spread);
  const md = Math.max(0, Math.min(minDist, sp * 2.5));
  const nPts = 300;
  const xs = new Float64Array(nPts);
  const ys = new Float64Array(nPts);
  const step = (3 * sp) / (nPts - 1);
  for (let i = 0; i < nPts; i++) {
    const x = i * step;
    xs[i] = x;
    ys[i] = x <= md ? 1.0 : Math.exp(-(x - md) / sp);
  }

  let a = 1.0;
  let b = 1.0;
  let lambda = 1e-3;

  const evalLoss = (ca: number, cb: number): number => {
    let s = 0;
    for (let i = 1; i < nPts; i++) {
      const pred = 1 / (1 + ca * Math.pow(xs[i], 2 * cb));
      const r = ys[i] - pred;
      s += r * r;
    }
    return s;
  };

  let curLoss = evalLoss(a, b);

  for (let iter = 0; iter < 150; iter++) {
    let j00 = 0,
      j01 = 0,
      j11 = 0;
    let g0 = 0,
      g1 = 0;

    for (let i = 1; i < nPts; i++) {
      const x = xs[i];
      const u = Math.pow(x, 2 * b);
      const denom = 1 + a * u;
      const f = 1 / denom;
      const r = ys[i] - f;
      const f2 = f * f;
      const dfda = -f2 * u;
      const dfdb = -f2 * a * u * 2 * Math.log(x);

      j00 += dfda * dfda;
      j01 += dfda * dfdb;
      j11 += dfdb * dfdb;
      g0 += dfda * r;
      g1 += dfdb * r;
    }

    const d00 = j00 + lambda * (j00 + 1e-6);
    const d11 = j11 + lambda * (j11 + 1e-6);
    const det = d00 * d11 - j01 * j01;
    if (Math.abs(det) < 1e-18) break;

    const da = (d11 * g0 - j01 * g1) / det;
    const db = (-j01 * g0 + d00 * g1) / det;

    const na = Math.max(1e-6, a + da);
    const nb = Math.max(1e-6, b + db);
    const nextLoss = evalLoss(na, nb);

    if (nextLoss < curLoss) {
      a = na;
      b = nb;
      curLoss = nextLoss;
      lambda = Math.max(1e-9, lambda * 0.5);
      if (Math.hypot(da, db) < 1e-10) break;
    } else {
      lambda = Math.min(1e9, lambda * 5.0);
    }
  }

  return { a, b };
}

interface FuzzyGraph {
  /** Directed edges (both (u, v) and (v, u) for symmetric fuzzy union W). */
  head: Int32Array;
  tail: Int32Array;
  weight: Float32Array;
  edgeCount: number;
  maxWeight: number;
}

/**
 * Compute smooth kNN distances (rho_i, sigma_i) and symmetrized fuzzy union graph:
 *   w_ij = mu_{j|i} + mu_{i|j} - mu_{j|i} * mu_{i|j}.
 */
function buildFuzzySimplicialSet(
  indices: Int32Array,
  distances: Float32Array,
  n: number,
  k: number,
  nNeighbors: number,
  minWeightRatio: number,
  signal?: AbortSignal,
): FuzzyGraph {
  const target = Math.log2(Math.max(2, nNeighbors));
  const rho = new Float64Array(n);
  const sigma = new Float64Array(n);

  // Global mean distance fallback for degenerate points
  let globalSum = 0;
  let globalCnt = 0;
  for (let i = 0; i < distances.length; i++) {
    const d = distances[i];
    if (Number.isFinite(d) && d > 0) {
      globalSum += d;
      globalCnt++;
    }
  }
  const meanGlobalDist = globalCnt > 0 ? globalSum / globalCnt : 1.0;

  // 1. Solve rho_i and sigma_i per point via bisection
  for (let i = 0; i < n; i++) {
    if ((i & 511) === 0) checkHighDimAbort(signal);
    const base = i * k;
    let r = 0;
    for (let m = 0; m < k; m++) {
      const d = distances[base + m];
      if (d > 0 && Number.isFinite(d)) {
        r = d;
        break;
      }
    }
    rho[i] = r;

    let lo = 0;
    let hi = Infinity;
    let mid = 1.0;
    for (let it = 0; it < 64; it++) {
      let psum = 0;
      for (let m = 0; m < k; m++) {
        const d = distances[base + m];
        if (!Number.isFinite(d)) continue;
        const diff = d - r;
        psum += diff > 0 ? Math.exp(-diff / mid) : 1.0;
      }
      if (Math.abs(psum - target) < 1e-5) break;
      if (psum > target) {
        hi = mid;
        mid = 0.5 * (lo + hi);
      } else {
        lo = mid;
        mid = Number.isFinite(hi) ? 0.5 * (lo + hi) : mid * 2.0;
      }
    }

    // Enforce smooth minimum scale matching umap-learn MIN_K_DIST_SCALE
    let rowMean = 0;
    for (let m = 0; m < k; m++) {
      const d = distances[base + m];
      if (Number.isFinite(d)) rowMean += d;
    }
    rowMean /= Math.max(1, k);
    const minSigma = 1e-3 * (r > 0 ? rowMean : meanGlobalDist);
    sigma[i] = Math.max(mid, minSigma, 1e-6);
  }

  // 2. Collect directed memberships mu_{j|i} and compute symmetric fuzzy union w_{ij}
  const dirMap = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const base = i * k;
    const ri = rho[i];
    const si = sigma[i];
    for (let m = 0; m < k; m++) {
      const j = indices[base + m];
      if (j < 0 || j === i) continue;
      const d = distances[base + m];
      const diff = d - ri;
      const mu = diff <= 0 ? 1.0 : Math.exp(-diff / si);
      dirMap.set(i * n + j, mu);
    }
  }

  // Combine undirected pairs (u < v): w = mu_uv + mu_vu - mu_uv * mu_vu
  const symWeights = new Map<number, number>();
  let maxW = 0;
  for (const [key, mu] of dirMap) {
    const i = Math.floor(key / n);
    const j = key - i * n;
    const u = i < j ? i : j;
    const v = i < j ? j : i;
    const uKey = u * n + v;
    if (symWeights.has(uKey)) continue;
    const muUV = dirMap.get(u * n + v) ?? 0;
    const muVU = dirMap.get(v * n + u) ?? 0;
    const w = muUV + muVU - muUV * muVU;
    if (w > 0) {
      symWeights.set(uKey, w);
      if (w > maxW) maxW = w;
    }
  }

  const cutoff = maxW * minWeightRatio;
  let keptUndir = 0;
  for (const w of symWeights.values()) {
    if (w >= cutoff) keptUndir++;
  }

  // Store both directions (u->v and v->u) so SGD samples uniformly over all directed fuzzy edges
  const edgeCount = keptUndir * 2;
  const head = new Int32Array(edgeCount);
  const tail = new Int32Array(edgeCount);
  const weight = new Float32Array(edgeCount);
  let pos = 0;
  for (const [uKey, w] of symWeights) {
    if (w < cutoff) continue;
    const u = Math.floor(uKey / n);
    const v = uKey - u * n;
    head[pos] = u;
    tail[pos] = v;
    weight[pos] = w;
    pos++;
    head[pos] = v;
    tail[pos] = u;
    weight[pos] = w;
    pos++;
  }

  return { head, tail, weight, edgeCount, maxWeight: maxW };
}

/**
 * Attempt normalized-Laplacian spectral initialization on a connected symmetric fuzzy graph.
 * Computes the top `dims` non-trivial eigenvectors of M = I + D^{-1/2} W D^{-1/2} orthogonal to D^{1/2} 1
 * using deterministic subspace iteration + Rayleigh-Ritz.
 * Returns null if the graph is disconnected or degenerate (triggering deterministic PCA/random fallback).
 */
function spectralInitEmbedding(
  graph: FuzzyGraph,
  n: number,
  dims: number,
  seed: number,
  signal?: AbortSignal,
): Float64Array | null {
  if (n <= dims + 3 || graph.edgeCount === 0) return null;

  // Build CSR adjacency & degrees
  const deg = new Float64Array(n);
  const rowPtr = new Int32Array(n + 1);
  for (let e = 0; e < graph.edgeCount; e++) {
    const u = graph.head[e];
    rowPtr[u + 1]++;
    deg[u] += graph.weight[e];
  }
  for (let i = 0; i < n; i++) {
    if (deg[i] <= 1e-12) return null; // isolated vertex
    rowPtr[i + 1] += rowPtr[i];
  }
  const colIdx = new Int32Array(graph.edgeCount);
  const colW = new Float32Array(graph.edgeCount);
  const cursor = rowPtr.slice();
  for (let e = 0; e < graph.edgeCount; e++) {
    const u = graph.head[e];
    const p = cursor[u]++;
    colIdx[p] = graph.tail[e];
    colW[p] = graph.weight[e];
  }

  // Connectivity check via BFS from node 0
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  visited[0] = 1;
  queue[qt++] = 0;
  while (qh < qt) {
    const u = queue[qh++];
    const start = rowPtr[u];
    const end = rowPtr[u + 1];
    for (let e = start; e < end; e++) {
      const v = colIdx[e];
      if (!visited[v]) {
        visited[v] = 1;
        queue[qt++] = v;
      }
    }
  }
  if (qt < n) return null; // disconnected graph -> fallback cleanly to PCA/random

  // D^{-1/2} and trivial eigenvector v0 = D^{1/2} 1 / ||D^{1/2} 1||
  const invSqrtD = new Float64Array(n);
  const v0 = new Float64Array(n);
  let v0NormSq = 0;
  for (let i = 0; i < n; i++) {
    const sd = Math.sqrt(deg[i]);
    invSqrtD[i] = 1 / sd;
    v0[i] = sd;
    v0NormSq += deg[i];
  }
  const invV0Norm = 1 / Math.sqrt(v0NormSq);
  for (let i = 0; i < n; i++) v0[i] *= invV0Norm;

  // Subspace iteration on m = min(dims + 3, n - 2) columns
  const m = Math.min(dims + 3, n - 2);
  const rng = createRng(seed ^ 0x61c88647);
  const Q: Float64Array[] = Array.from({ length: m }, () => {
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = rng.nextGaussian();
    return v;
  });
  const Z: Float64Array[] = Array.from({ length: m }, () => new Float64Array(n));

  const orthonormalize = (vecs: Float64Array[]): boolean => {
    for (let c = 0; c < vecs.length; c++) {
      const v = vecs[c];
      // Project out trivial eigenvector v0
      let dot0 = 0;
      for (let i = 0; i < n; i++) dot0 += v[i] * v0[i];
      for (let i = 0; i < n; i++) v[i] -= dot0 * v0[i];

      // Modified Gram-Schmidt against previous columns (twice for numerical stability)
      for (let pass = 0; pass < 2; pass++) {
        for (let prev = 0; prev < c; prev++) {
          const u = vecs[prev];
          let dot = 0;
          for (let i = 0; i < n; i++) dot += v[i] * u[i];
          for (let i = 0; i < n; i++) v[i] -= dot * u[i];
        }
      }
      let normSq = 0;
      for (let i = 0; i < n; i++) normSq += v[i] * v[i];
      if (normSq < 1e-18) return false;
      const inv = 1 / Math.sqrt(normSq);
      for (let i = 0; i < n; i++) v[i] *= inv;
    }
    return true;
  };

  if (!orthonormalize(Q)) return null;

  const applyM = (src: Float64Array, dst: Float64Array) => {
    // dst = (I + D^{-1/2} W D^{-1/2}) src
    for (let u = 0; u < n; u++) {
      let s = 0;
      const start = rowPtr[u];
      const end = rowPtr[u + 1];
      for (let e = start; e < end; e++) {
        const v = colIdx[e];
        s += colW[e] * invSqrtD[v] * src[v];
      }
      dst[u] = src[u] + invSqrtD[u] * s;
    }
  };

  const maxIters = 80;
  for (let it = 0; it < maxIters; it++) {
    if ((it & 7) === 0) checkHighDimAbort(signal);
    for (let c = 0; c < m; c++) applyM(Q[c], Z[c]);
    if (!orthonormalize(Z)) return null;

    // Check convergence on top `dims` subspace via trace overlap
    let overlap = 0;
    for (let c = 0; c < dims; c++) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += Q[c][i] * Z[c][i];
      overlap += Math.abs(dot);
    }
    for (let c = 0; c < m; c++) Q[c].set(Z[c]);
    if (dims - overlap < 1e-5 && it >= 10) break;
  }

  // Rayleigh-Ritz on m x m projected matrix H = Q^T M Q
  for (let c = 0; c < m; c++) applyM(Q[c], Z[c]);
  const H = new Float64Array(m * m);
  for (let a = 0; a < m; a++) {
    for (let b = a; b < m; b++) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += Q[a][i] * Z[b][i];
      H[a * m + b] = dot;
      H[b * m + a] = dot;
    }
  }
  const { eigenvectors } = jacobiEigenSymmetric(H, m);

  // Assemble embedding Y = D^{-1/2} (Q * eigenvectors[:, 0..dims-1])
  const Y = new Float64Array(n * dims);
  let maxAbs = 0;
  for (let i = 0; i < n; i++) {
    const scaleD = invSqrtD[i];
    const yOff = i * dims;
    for (let d = 0; d < dims; d++) {
      let s = 0;
      for (let c = 0; c < m; c++) s += Q[c][i] * eigenvectors[c * m + d];
      const val = s * scaleD;
      Y[yOff + d] = val;
      if (Math.abs(val) > maxAbs) maxAbs = Math.abs(val);
    }
  }
  if (!Number.isFinite(maxAbs) || maxAbs < 1e-10) return null;

  // Scale to [-10, 10] + tiny seeded jitter (matches umap-learn)
  const factor = 10.0 / maxAbs;
  for (let i = 0; i < Y.length; i++) {
    Y[i] = Y[i] * factor + rng.nextGaussian() * 1e-4;
  }
  return Y;
}

function clampGrad(v: number): number {
  if (v > 4.0) return 4.0;
  if (v < -4.0) return -4.0;
  return v;
}

export const umapAlgorithm: HighDimAlgorithm<UmapParams> = {
  id: 'umap',
  name: 'UMAP',
  category: 'dimred',
  version: '1.0.0',
  description:
    'Uniform Manifold Approximation and Projection with fuzzy simplicial set union, spectral initialization, and negative-sampling SGD.',
  defaultParams: DEFAULT_UMAP_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.nNeighbors) || params.nNeighbors < 2 || params.nNeighbors > 200) {
      return 'n_neighbors must be between 2 and 200.';
    }
    if (!Number.isFinite(params.minDist) || params.minDist < 0 || params.minDist >= 1) {
      return 'min_dist must be in [0, 1).';
    }
    if (!Number.isFinite(params.spread) || params.spread <= 0 || params.spread > 20) {
      return 'spread must be between 0 and 20.';
    }
    if (params.epochs !== 'auto' && (!Number.isFinite(params.epochs) || params.epochs < 20 || params.epochs > 3000)) {
      return 'epochs must be "auto" or between 20 and 3000.';
    }
    if (!Number.isFinite(params.negativeSampleRate) || params.negativeSampleRate < 1 || params.negativeSampleRate > 30) {
      return 'negative_sample_rate must be between 1 and 30.';
    }
    if (!Number.isFinite(params.learningRate) || params.learningRate <= 0 || params.learningRate > 10) {
      return 'learning_rate must be between 0 and 10.';
    }
    if (params.dims !== 2 && params.dims !== 3) {
      return 'Output dimensions must be 2 or 3.';
    }
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 2) {
      return 'UMAP requires at least 2 feature channels.';
    }
    if (ctx?.nEvents !== undefined && ctx.nEvents < 6) {
      return 'UMAP requires at least 6 events.';
    }
    return null;
  },

  run(input: HighDimInput, rawParams: UmapParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    checkHighDimAbort(signal);
    const t0 = performance.now();
    const params: UmapParams = { ...DEFAULT_UMAP_PARAMS, ...rawParams };
    const err = umapAlgorithm.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
    if (err) throw new Error(err);

    const warnings: string[] = [];
    const nTotal = input.nEvents;
    const p = input.channels.length;
    const dims = params.dims;
    const seed = Math.trunc(params.seed);

    progress({ pct: 2, stage: 'Preparing feature matrix' });
    const prepared = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
    checkHighDimAbort(signal);

    // Enforce maxEvents cap via deterministic seeded downsampling
    const maxEvents = Math.max(10, Math.floor(params.maxEvents || 100_000));
    const downsampled = nTotal > maxEvents;
    let embedIndices: Int32Array | null = null;
    let XEmbed: Float32Array;
    let nEmbed: number;

    if (downsampled) {
      nEmbed = maxEvents;
      embedIndices = seededSampleIndices(nTotal, nEmbed, seed, true);
      XEmbed = new Float32Array(nEmbed * p);
      for (let i = 0; i < nEmbed; i++) {
        const srcOff = embedIndices[i] * p;
        XEmbed.set(prepared.data.subarray(srcOff, srcOff + p), i * p);
      }
      warnings.push(
        `Input (${nTotal.toLocaleString()} events) exceeded UMAP cap (${maxEvents.toLocaleString()}); embedded ${nEmbed.toLocaleString()} seeded events${params.inferUnembedded ? ' and inferred remaining events via k=5 NN.' : '.'}`,
      );
    } else {
      nEmbed = nTotal;
      XEmbed = prepared.data;
    }

    const effNeighbors = Math.max(2, Math.min(Math.round(params.nNeighbors), nEmbed - 1));
    if (effNeighbors < params.nNeighbors) {
      warnings.push(`n_neighbors clamped from ${params.nNeighbors} to ${effNeighbors} for ${nEmbed} events.`);
    }
    const epochs =
      params.epochs === 'auto'
        ? nEmbed > 10_000
          ? 200
          : 500
        : Math.max(20, Math.round(params.epochs));

    // 1. kNN graph (exact n <= 20k, RP-forest + NN-Descent n > 20k)
    const kSearch = Math.max(1, effNeighbors - 1);
    const knn = findKnn(XEmbed, nEmbed, p, kSearch, {
      metric: input.metric,
      seed,
      progress: (u) =>
        progress({
          pct: 4 + Math.round(u.pct * 0.24),
          stage: u.stage,
        }),
      signal,
    });
    if (knn.approximate && knn.measuredRecall !== undefined && knn.measuredRecall < 0.9) {
      warnings.push(`Approximate kNN recall measured at ${(knn.measuredRecall * 100).toFixed(1)}% (< 90%).`);
    }

    // 2. Fuzzy simplicial set union
    progress({ pct: 30, stage: 'Building fuzzy simplicial set' });
    const graph = buildFuzzySimplicialSet(
      knn.indices,
      knn.distances,
      nEmbed,
      knn.k,
      effNeighbors,
      1 / epochs,
      signal,
    );
    checkHighDimAbort(signal);

    // 3. Fit (a, b) curve parameters
    const { a, b } = findAbParams(params.spread, params.minDist);

    // 4. Initialize embedding (spectral with PCA/random fallback)
    progress({ pct: 36, stage: `Initializing ${dims}D layout (${params.init})` });
    let Y: Float64Array | null = null;
    let initUsed: 'spectral' | 'pca' | 'random' = params.init;
    const rng = createRng(seed ^ 0x9e3779b9);

    if (params.init === 'spectral') {
      Y = spectralInitEmbedding(graph, nEmbed, dims, seed, signal);
      if (!Y) {
        if (p >= dims) {
          initUsed = 'pca';
          Y = pcaInitEmbedding(XEmbed, nEmbed, p, dims, 2.5);
          // Scale to [-10, 10] with tiny jitter
          let maxAbs = 0;
          for (let i = 0; i < Y.length; i++) if (Math.abs(Y[i]) > maxAbs) maxAbs = Math.abs(Y[i]);
          const sc = maxAbs > 1e-10 ? 10.0 / maxAbs : 1.0;
          for (let i = 0; i < Y.length; i++) Y[i] = Y[i] * sc + rng.nextGaussian() * 1e-4;
          warnings.push('Fuzzy kNN graph has multiple connected components; fell back from spectral to PCA initialization.');
        } else {
          initUsed = 'random';
        }
      }
    } else if (params.init === 'pca' && p >= dims) {
      Y = pcaInitEmbedding(XEmbed, nEmbed, p, dims, 2.5);
      let maxAbs = 0;
      for (let i = 0; i < Y.length; i++) if (Math.abs(Y[i]) > maxAbs) maxAbs = Math.abs(Y[i]);
      const sc = maxAbs > 1e-10 ? 10.0 / maxAbs : 1.0;
      for (let i = 0; i < Y.length; i++) Y[i] = Y[i] * sc + rng.nextGaussian() * 1e-4;
    }

    if (!Y) {
      initUsed = 'random';
      Y = new Float64Array(nEmbed * dims);
      for (let i = 0; i < Y.length; i++) Y[i] = (rng.next() * 2 - 1) * 10.0;
    }

    // 5. Cross-entropy SGD with negative sampling
    const { head, tail, weight, edgeCount, maxWeight } = graph;
    const epochsPerSample = new Float64Array(edgeCount);
    const epochOfNextSample = new Float64Array(edgeCount);
    const epochsPerNegSample = new Float64Array(edgeCount);
    const epochOfNextNegSample = new Float64Array(edgeCount);
    const negRate = Math.max(1, params.negativeSampleRate);

    for (let e = 0; e < edgeCount; e++) {
      const eps = maxWeight > 0 ? maxWeight / Math.max(weight[e], 1e-12) : 1.0;
      epochsPerSample[e] = eps;
      epochOfNextSample[e] = eps;
      const epn = eps / negRate;
      epochsPerNegSample[e] = epn;
      epochOfNextNegSample[e] = epn;
    }

    const reportEvery = Math.max(10, Math.floor(epochs / 20));
    const lr0 = params.learningRate;
    const neg2ab = -2.0 * a * b;
    const twoB = 2.0 * b;
    const sgdRng = createRng(seed ^ 0x5bf03635);

    for (let ep = 0; ep < epochs; ep++) {
      checkHighDimAbort(signal);
      const alpha = lr0 * (1.0 - ep / epochs);

      for (let e = 0; e < edgeCount; e++) {
        if (epochOfNextSample[e] > ep) continue;

        const j = head[e];
        const k = tail[e];
        const jOff = j * dims;
        const kOff = k * dims;

        // Attractive force along edge (j, k)
        let distSq = 0;
        for (let d = 0; d < dims; d++) {
          const diff = Y[jOff + d] - Y[kOff + d];
          distSq += diff * diff;
        }
        if (distSq > 0) {
          const powB = Math.pow(distSq, b);
          const gradCoeff = (neg2ab * (powB / distSq)) / (1.0 + a * powB);
          for (let d = 0; d < dims; d++) {
            const g = clampGrad(gradCoeff * (Y[jOff + d] - Y[kOff + d]));
            const delta = alpha * g;
            Y[jOff + d] += delta;
            Y[kOff + d] -= delta;
          }
        }
        epochOfNextSample[e] += epochsPerSample[e];

        // Repulsive updates via negative sampling
        const nNeg = Math.floor((ep - epochOfNextNegSample[e]) / epochsPerNegSample[e]);
        for (let s = 0; s < nNeg; s++) {
          const neg = sgdRng.nextInt(nEmbed);
          if (neg === j) continue;
          const nOff = neg * dims;
          let ndSq = 0;
          for (let d = 0; d < dims; d++) {
            const diff = Y[jOff + d] - Y[nOff + d];
            ndSq += diff * diff;
          }
          if (ndSq > 0) {
            const gradCoeff = twoB / ((0.001 + ndSq) * (1.0 + a * Math.pow(ndSq, b)));
            for (let d = 0; d < dims; d++) {
              const g = clampGrad(gradCoeff * (Y[jOff + d] - Y[nOff + d]));
              Y[jOff + d] += alpha * g;
            }
          } else {
            for (let d = 0; d < dims; d++) {
              Y[jOff + d] += alpha * (sgdRng.next() < 0.5 ? 4.0 : -4.0);
            }
          }
        }
        epochOfNextNegSample[e] += nNeg * epochsPerNegSample[e];
      }

      if (ep === 0 || ep === epochs - 1 || (ep + 1) % reportEvery === 0) {
        const pct = 38 + Math.round(((ep + 1) / epochs) * (downsampled && params.inferUnembedded ? 52 : 60));
        progress({
          pct,
          stage: `UMAP epoch ${ep + 1}/${epochs}`,
          iteration: ep + 1,
          totalIterations: epochs,
          preview2d: makePreview2d(Y, nEmbed, dims, 3500),
        });
      }
    }

    // Center embedding around 0 for neat default plotting axes
    for (let d = 0; d < dims; d++) {
      let sum = 0;
      for (let i = 0; i < nEmbed; i++) sum += Y[i * dims + d];
      const mean = sum / nEmbed;
      for (let i = 0; i < nEmbed; i++) Y[i * dims + d] -= mean;
    }

    // 6. Assemble derived channels (with optional k=5 NN inference for unembedded events)
    const prefix = params.prefix.trim() || 'UMAP';
    const channels: DerivedChannelOutput[] = [];
    let nInferred = 0;

    if (downsampled && embedIndices) {
      if (params.inferUnembedded) {
        const inf = inferUnembeddedByKnn(prepared.data, nTotal, p, embedIndices, Y, dims, {
          k: 5,
          metric: input.metric,
          seed,
          progress,
          signal,
        });
        nInferred = inf.nInferred;
        for (let d = 0; d < dims; d++) {
          channels.push({
            name: `${prefix}${d + 1}`,
            label: `${prefix} ${d + 1}`,
            values: inf.fullCoords[d],
            inferred: true,
          });
        }
        channels.push({
          name: `${prefix}_inferred`,
          label: `${prefix} Inferred (0=computed, 1=inferred)`,
          values: inf.inferredFlag,
          categorical: true,
        });
      } else {
        for (let d = 0; d < dims; d++) {
          const full = new Float32Array(nTotal);
          full.fill(NaN);
          for (let i = 0; i < nEmbed; i++) full[embedIndices[i]] = Y[i * dims + d];
          channels.push({
            name: `${prefix}${d + 1}`,
            label: `${prefix} ${d + 1}`,
            values: full,
          });
        }
      }
    } else {
      for (let d = 0; d < dims; d++) {
        const col = new Float32Array(nTotal);
        for (let i = 0; i < nTotal; i++) col[i] = Y[i * dims + d];
        channels.push({
          name: `${prefix}${d + 1}`,
          label: `${prefix} ${d + 1}`,
          values: col,
        });
      }
    }

    const summary: UmapSummary = {
      kind: 'umap',
      dims,
      nNeighbors: effNeighbors,
      minDist: params.minDist,
      spread: params.spread,
      a,
      b,
      epochs,
      negativeSampleRate: negRate,
      learningRate: lr0,
      initRequested: params.init,
      initUsed,
      nEmbedded: nEmbed,
      nInferred,
      knnApproximate: knn.approximate,
      ...(knn.measuredRecall !== undefined ? { knnRecall: knn.measuredRecall } : {}),
    };

    progress({
      pct: 100,
      stage: 'UMAP complete',
      iteration: epochs,
      totalIterations: epochs,
      preview2d: makePreview2d(Y, nEmbed, dims, 3500),
    });

    return {
      channels,
      summary,
      warnings,
      elapsedMs: performance.now() - t0,
    };
  },
};
