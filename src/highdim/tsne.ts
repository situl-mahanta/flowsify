// SPDX-License-Identifier: AGPL-3.0-only
// t-Distributed Stochastic Neighbor Embedding (t-SNE) — exact & Barnes-Hut quadtree/octree
// with opt-SNE-style learning-rate & early-exaggeration controls, Jacobs adaptive gains,
// live KL curve + 2D preview streaming, early stopping, and k=5 NN inference for unembedded events.
//
// References:
//   van der Maaten & Hinton (2008) JMLR 9:2579-2605
//   van der Maaten (2014) JMLR 15:3221-3245 (Barnes-Hut-SNE)
//   Belkina et al. (2019) Nat Commun 10:5415 (opt-SNE)
import { inferUnembeddedByKnn, makePreview2d, pcaInitEmbedding } from './embedUtils';
import { findKnn } from './knn';
import { prepareMatrix, rowDistance } from './prep';
import { createRng, seededSampleIndices } from './rng';
import {
  checkHighDimAbort,
  type DerivedChannelOutput,
  type DerivedResult,
  type DistanceMetric,
  type HighDimAlgorithm,
  type HighDimInput,
  type ProgressCallback,
  type TsneSummary,
} from './types';

export const TSNE_QUANTITATIVE_DISCLAIMER =
  't-SNE preserves local neighbourhoods only; inter-cluster distances and apparent cluster sizes in t-SNE space are not quantitative.';

export interface TsneParams extends Record<string, unknown> {
  /** Target perplexity (5–100, default 30). */
  perplexity: number;
  /** Maximum optimization iterations (default 750). */
  iterations: number;
  /** Learning rate eta; 'auto' uses max(200, n / earlyExaggeration / 4) (opt-SNE style). */
  learningRate: 'auto' | number;
  /** Early exaggeration multiplier alpha (default 12). */
  earlyExaggeration: number;
  /** Number of early exaggeration iterations (default 250). */
  earlyExagIters: number;
  /** Output dimensions: 2 or 3 (default 2). */
  dims: 2 | 3;
  /** Initialization strategy: 'pca' (scaled to sd 1e-4, default) or 'random'. */
  init: 'pca' | 'random';
  /** Barnes-Hut opening angle theta (0 = exact all-pairs, default 0.5). */
  theta: number;
  /** Cap on directly embedded events before automatic downsampling (default 100,000). */
  maxEvents: number;
  /** If downsampled due to maxEvents, infer coordinates for remaining events via k=5 NN mean (default true). */
  inferUnembedded: boolean;
  /** Channel prefix (default 'tSNE' -> tSNE1, tSNE2 [, tSNE3]). */
  prefix: string;
  /** Deterministic PRNG seed (default 42). */
  seed: number;
}

export const DEFAULT_TSNE_PARAMS: TsneParams = {
  perplexity: 30,
  iterations: 750,
  learningRate: 'auto',
  earlyExaggeration: 12,
  earlyExagIters: 250,
  dims: 2,
  init: 'pca',
  theta: 0.5,
  maxEvents: 100_000,
  inferUnembedded: true,
  prefix: 'tSNE',
  seed: 42,
};

export interface SparseAffinityP {
  /** Undirected edge endpoints (u < v). */
  edgeU: Int32Array;
  edgeV: Int32Array;
  /** Symmetric joint probabilities p_uv = (p_{v|u} + p_{u|v}) / (2n); 2 * sum(edgeP) ≈ 1. */
  edgeP: Float64Array;
  edgeCount: number;
  maxPerplexityError: number;
  knnApproximate: boolean;
  knnRecall?: number;
}

/**
 * Solve beta_i = 1 / (2 sigma_i^2) by bisection for one row of squared distances so that
 * perplexity(P_{.|i}) = 2^{H_i} matches `targetPerp` within < 1e-6.
 * Writes normalized conditional probabilities into `outProbs` and returns |actualPerp - targetPerp|.
 */
function solveRowPerplexity(
  dSq: Float64Array,
  count: number,
  targetPerp: number,
  outProbs: Float64Array,
): number {
  const targetH = Math.log(targetPerp); // natural log of target perplexity
  let minD2 = Infinity;
  for (let m = 0; m < count; m++) {
    if (dSq[m] < minD2) minD2 = dSq[m];
  }

  let beta = 1.0;
  let betaMin = -Infinity;
  let betaMax = Infinity;
  let sumP = 1.0;
  let hNat = 0.0;

  for (let iter = 0; iter < 64; iter++) {
    sumP = 0.0;
    let sumUd = 0.0;
    for (let m = 0; m < count; m++) {
      const u = dSq[m] - minD2;
      const val = Math.exp(-beta * u);
      outProbs[m] = val;
      sumP += val;
      sumUd += u * val;
    }
    if (sumP <= 1e-300) {
      // Beta too large, pull down
      betaMax = beta;
      beta = Number.isFinite(betaMin) ? 0.5 * (betaMin + betaMax) : beta * 0.5;
      continue;
    }
    hNat = Math.log(sumP) + (beta * sumUd) / sumP;
    const hDiff = hNat - targetH;
    if (Math.abs(hDiff) < 1e-7) break;
    if (hDiff > 0) {
      // Entropy too high -> increase beta (narrower Gaussian)
      betaMin = beta;
      beta = Number.isFinite(betaMax) ? 0.5 * (betaMin + betaMax) : beta * 2.0;
    } else {
      // Entropy too low -> decrease beta (wider Gaussian)
      betaMax = beta;
      beta = Number.isFinite(betaMin) ? 0.5 * (betaMin + betaMax) : beta * 0.5;
    }
  }

  if (sumP > 0) {
    const inv = 1 / sumP;
    for (let m = 0; m < count; m++) outProbs[m] *= inv;
  } else {
    const inv = 1 / Math.max(1, count);
    for (let m = 0; m < count; m++) outProbs[m] = inv;
  }

  const actualPerp = Math.exp(hNat);
  return Math.abs(actualPerp - targetPerp);
}

/**
 * Compute symmetrized high-D affinity graph P (exact all-pairs for n <= 2000, sparse 3*Perp kNN for n > 2000).
 * Exported for direct perplexity calibration unit testing.
 */
export function computePerplexityP(
  X: Float32Array,
  n: number,
  p: number,
  perplexity: number,
  opts: {
    metric?: DistanceMetric;
    seed?: number;
    progress?: ProgressCallback;
    signal?: AbortSignal;
  } = {},
): SparseAffinityP {
  const metric = opts.metric ?? 'euclidean';
  const seed = opts.seed ?? 42;
  const effPerp = Math.max(1.5, Math.min(perplexity, (n - 1) / 3));

  let maxPerpErr = 0;

  if (n <= 2000) {
    // Exact all-pairs conditional probabilities
    const dSq = new Float64Array(n - 1);
    const rowProbs = new Float64Array(n - 1);
    const P = new Float64Array(n * n);

    for (let i = 0; i < n; i++) {
      if ((i & 63) === 0) {
        checkHighDimAbort(opts.signal);
        opts.progress?.({
          pct: Math.round((i / n) * 20),
          stage: `Calibrating high-D affinities (${i}/${n})`,
        });
      }
      const aOff = i * p;
      let m = 0;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const d = rowDistance(X, aOff, j * p, p, metric);
        dSq[m++] = d * d;
      }
      const err = solveRowPerplexity(dSq, n - 1, effPerp, rowProbs);
      if (err > maxPerpErr) maxPerpErr = err;

      m = 0;
      const rowOff = i * n;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        P[rowOff + j] = rowProbs[m++];
      }
    }

    // Symmetrize into undirected edges (u < v)
    const inv2n = 1 / (2 * n);
    const threshold = 1e-12;
    let count = 0;
    for (let u = 0; u < n; u++) {
      const uOff = u * n;
      for (let v = u + 1; v < n; v++) {
        const pij = (P[uOff + v] + P[v * n + u]) * inv2n;
        if (pij > threshold) count++;
      }
    }

    const edgeU = new Int32Array(count);
    const edgeV = new Int32Array(count);
    const edgeP = new Float64Array(count);
    let idx = 0;
    let sumP = 0;
    for (let u = 0; u < n; u++) {
      const uOff = u * n;
      for (let v = u + 1; v < n; v++) {
        const pij = (P[uOff + v] + P[v * n + u]) * inv2n;
        if (pij > threshold) {
          edgeU[idx] = u;
          edgeV[idx] = v;
          edgeP[idx] = pij;
          sumP += 2 * pij;
          idx++;
        }
      }
    }
    if (sumP > 0) {
      const renorm = 1 / sumP;
      for (let e = 0; e < count; e++) edgeP[e] *= renorm;
    }

    return {
      edgeU,
      edgeV,
      edgeP,
      edgeCount: count,
      maxPerplexityError: maxPerpErr,
      knnApproximate: false,
    };
  }

  // Sparse P via 3*Perp nearest neighbours for n > 2000
  const k = Math.min(n - 1, Math.max(6, Math.ceil(3 * effPerp)));
  const knn = findKnn(X, n, p, k, {
    metric,
    seed,
    progress: (u) =>
      opts.progress?.({
        pct: Math.round(u.pct * 0.2),
        stage: u.stage,
      }),
    signal: opts.signal,
  });

  const dSq = new Float64Array(k);
  const rowProbs = new Float64Array(k);
  // Accumulate symmetrized undirected pairs (u < v) via compact hash map keyed by u * n + v
  const symMap = new Map<number, number>();
  const inv2n = 1 / (2 * n);

  for (let i = 0; i < n; i++) {
    if ((i & 255) === 0) {
      checkHighDimAbort(opts.signal);
      opts.progress?.({
        pct: 20 + Math.round((i / n) * 8),
        stage: `Calibrating sparse affinities (${i.toLocaleString()}/${n.toLocaleString()})`,
      });
    }
    const base = i * k;
    let valid = 0;
    for (let m = 0; m < k; m++) {
      if (knn.indices[base + m] < 0) continue;
      const d = knn.distances[base + m];
      dSq[valid++] = d * d;
    }
    if (valid === 0) continue;
    const err = solveRowPerplexity(dSq, valid, Math.min(effPerp, valid - 1 > 1 ? effPerp : 1.5), rowProbs);
    if (err > maxPerpErr) maxPerpErr = err;

    let pos = 0;
    for (let m = 0; m < k; m++) {
      const j = knn.indices[base + m];
      if (j < 0) continue;
      const prob = rowProbs[pos++] * inv2n;
      if (prob <= 1e-15) continue;
      const u = i < j ? i : j;
      const v = i < j ? j : i;
      const key = u * n + v;
      symMap.set(key, (symMap.get(key) ?? 0) + prob);
    }
  }

  const count = symMap.size;
  const edgeU = new Int32Array(count);
  const edgeV = new Int32Array(count);
  const edgeP = new Float64Array(count);
  let idx = 0;
  let sumP = 0;
  for (const [key, val] of symMap) {
    const u = Math.floor(key / n);
    const v = key - u * n;
    edgeU[idx] = u;
    edgeV[idx] = v;
    edgeP[idx] = val;
    sumP += 2 * val;
    idx++;
  }
  if (sumP > 0) {
    const renorm = 1 / sumP;
    for (let e = 0; e < count; e++) edgeP[e] *= renorm;
  }

  return {
    edgeU,
    edgeV,
    edgeP,
    edgeCount: count,
    maxPerplexityError: maxPerpErr,
    knnApproximate: knn.approximate,
    knnRecall: knn.measuredRecall,
  };
}

/**
 * Flat typed-array Barnes-Hut Quadtree (2D) / Octree (3D) for O(n log n) repulsive forces.
 * Reused across iterations to avoid GC pressure.
 */
class BarnesHutTree {
  readonly dims: 2 | 3;
  readonly branch: number;
  private cap: number;
  nodeCount = 0;
  cx: Float64Array;
  cy: Float64Array;
  cz: Float64Array;
  half: Float64Array;
  comX: Float64Array;
  comY: Float64Array;
  comZ: Float64Array;
  mass: Int32Array;
  pointIdx: Int32Array;
  children: Int32Array;
  private stack: Int32Array;

  constructor(n: number, dims: 2 | 3) {
    this.dims = dims;
    this.branch = dims === 2 ? 4 : 8;
    this.cap = Math.max(1024, n * 4);
    this.cx = new Float64Array(this.cap);
    this.cy = new Float64Array(this.cap);
    this.cz = new Float64Array(dims === 3 ? this.cap : 1);
    this.half = new Float64Array(this.cap);
    this.comX = new Float64Array(this.cap);
    this.comY = new Float64Array(this.cap);
    this.comZ = new Float64Array(dims === 3 ? this.cap : 1);
    this.mass = new Int32Array(this.cap);
    this.pointIdx = new Int32Array(this.cap);
    this.children = new Int32Array(this.cap * this.branch);
    this.stack = new Int32Array(1024);
  }

  private grow(): void {
    const nextCap = this.cap * 2;
    const growF64 = (arr: Float64Array) => {
      const out = new Float64Array(nextCap);
      out.set(arr);
      return out;
    };
    const growI32 = (arr: Int32Array, len = nextCap) => {
      const out = new Int32Array(len);
      out.set(arr);
      return out;
    };
    this.cx = growF64(this.cx);
    this.cy = growF64(this.cy);
    if (this.dims === 3) this.cz = growF64(this.cz);
    this.half = growF64(this.half);
    this.comX = growF64(this.comX);
    this.comY = growF64(this.comY);
    if (this.dims === 3) this.comZ = growF64(this.comZ);
    this.mass = growI32(this.mass);
    this.pointIdx = growI32(this.pointIdx);
    this.children = growI32(this.children, nextCap * this.branch);
    this.cap = nextCap;
  }

  private allocNode(cx: number, cy: number, cz: number, half: number): number {
    if (this.nodeCount >= this.cap) this.grow();
    const id = this.nodeCount++;
    this.cx[id] = cx;
    this.cy[id] = cy;
    if (this.dims === 3) this.cz[id] = cz;
    this.half[id] = half;
    this.comX[id] = 0;
    this.comY[id] = 0;
    if (this.dims === 3) this.comZ[id] = 0;
    this.mass[id] = 0;
    this.pointIdx[id] = -1;
    const base = id * this.branch;
    for (let b = 0; b < this.branch; b++) this.children[base + b] = -1;
    return id;
  }

  private childSlot(node: number, px: number, py: number, pz: number): number {
    let slot = 0;
    if (px >= this.cx[node]) slot |= 1;
    if (py >= this.cy[node]) slot |= 2;
    if (this.dims === 3 && pz >= this.cz[node]) slot |= 4;
    return slot;
  }

  private getOrCreateChild(node: number, slot: number): number {
    const idx = node * this.branch + slot;
    const existing = this.children[idx];
    if (existing >= 0) return existing;
    const h = this.half[node] * 0.5;
    const ncx = this.cx[node] + (slot & 1 ? h : -h);
    const ncy = this.cy[node] + (slot & 2 ? h : -h);
    const ncz = this.dims === 3 ? this.cz[node] + (slot & 4 ? h : -h) : 0;
    const child = this.allocNode(ncx, ncy, ncz, h);
    this.children[node * this.branch + slot] = child;
    return child;
  }

  build(Y: Float64Array, n: number): void {
    this.nodeCount = 0;
    const d3 = this.dims === 3;
    let minX = Infinity,
      maxX = -Infinity;
    let minY = Infinity,
      maxY = -Infinity;
    let minZ = Infinity,
      maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const off = i * this.dims;
      const x = Y[off];
      const y = Y[off + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (d3) {
        const z = Y[off + 2];
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    const rcx = 0.5 * (minX + maxX);
    const rcy = 0.5 * (minY + maxY);
    const rcz = d3 ? 0.5 * (minZ + maxZ) : 0;
    const span = Math.max(maxX - minX, maxY - minY, d3 ? maxZ - minZ : 0, 1e-4);
    this.allocNode(rcx, rcy, rcz, span * 0.505);

    const MAX_DEPTH = 40;
    for (let i = 0; i < n; i++) {
      const off = i * this.dims;
      const px = Y[off];
      const py = Y[off + 1];
      const pz = d3 ? Y[off + 2] : 0;

      let node = 0;
      let depth = 0;
      while (true) {
        this.mass[node]++;
        this.comX[node] += px;
        this.comY[node] += py;
        if (d3) this.comZ[node] += pz;

        if (this.mass[node] === 1) {
          this.pointIdx[node] = i;
          break;
        }
        if (depth >= MAX_DEPTH) {
          // Coincident or numerically indistinguishable points stay grouped in this leaf
          this.pointIdx[node] = -2;
          break;
        }
        const existingPt = this.pointIdx[node];
        if (existingPt >= 0) {
          // Split leaf by moving previous point into its child
          this.pointIdx[node] = -1;
          const eOff = existingPt * this.dims;
          const ex = Y[eOff];
          const ey = Y[eOff + 1];
          const ez = d3 ? Y[eOff + 2] : 0;
          const eSlot = this.childSlot(node, ex, ey, ez);
          const eChild = this.getOrCreateChild(node, eSlot);
          this.mass[eChild] = 1;
          this.comX[eChild] = ex;
          this.comY[eChild] = ey;
          if (d3) this.comZ[eChild] = ez;
          this.pointIdx[eChild] = existingPt;
        }
        const slot = this.childSlot(node, px, py, pz);
        node = this.getOrCreateChild(node, slot);
        depth++;
      }
    }

    // Finalize centers of mass
    for (let id = 0; id < this.nodeCount; id++) {
      const m = this.mass[id];
      if (m > 1) {
        const inv = 1 / m;
        this.comX[id] *= inv;
        this.comY[id] *= inv;
        if (d3) this.comZ[id] *= inv;
      }
    }
  }

  /**
   * Compute unnormalized repulsive forces into `negF` (length n * dims) and return normalization constant Z.
   */
  computeRepulsion(Y: Float64Array, n: number, theta: number, negF: Float64Array): number {
    negF.fill(0);
    const thetaSq = theta * theta;
    const d3 = this.dims === 3;
    const branch = this.branch;
    let totalZ = 0;

    for (let i = 0; i < n; i++) {
      const off = i * this.dims;
      const px = Y[off];
      const py = Y[off + 1];
      const pz = d3 ? Y[off + 2] : 0;

      let fx = 0;
      let fy = 0;
      let fz = 0;
      let zi = 0;

      let sp = 0;
      this.stack[sp++] = 0;

      while (sp > 0) {
        const node = this.stack[--sp];
        const pt = this.pointIdx[node];
        const m = this.mass[node];
        if (pt === i && m === 1) continue;

        const dx = px - this.comX[node];
        const dy = py - this.comY[node];
        const dz = d3 ? pz - this.comZ[node] : 0;
        const d2 = dx * dx + dy * dy + dz * dz;

        const width = 2 * this.half[node];
        if (pt !== -1 || width * width < thetaSq * d2) {
          // Leaf or sufficiently distant internal node
          const effMass = pt === -2 && d2 === 0 ? Math.max(0, m - 1) : m;
          const w = 1 / (1 + d2);
          const mw = effMass * w;
          zi += mw;
          const mult = mw * w;
          fx += mult * dx;
          fy += mult * dy;
          if (d3) fz += mult * dz;
        } else {
          // Push children
          const base = node * branch;
          if (sp + branch >= this.stack.length) {
            const next = new Int32Array(this.stack.length * 2);
            next.set(this.stack);
            this.stack = next;
          }
          for (let b = 0; b < branch; b++) {
            const ch = this.children[base + b];
            if (ch >= 0) this.stack[sp++] = ch;
          }
        }
      }

      negF[off] = fx;
      negF[off + 1] = fy;
      if (d3) negF[off + 2] = fz;
      totalZ += zi;
    }

    return Math.max(totalZ, 1e-12);
  }
}

export const tsneAlgorithm: HighDimAlgorithm<TsneParams> = {
  id: 'tsne',
  name: 't-SNE',
  category: 'dimred',
  version: '1.0.0',
  description:
    't-Distributed Stochastic Neighbor Embedding (exact & Barnes-Hut quadtree/octree) with opt-SNE learning-rate controls and live KL convergence.',
  defaultParams: DEFAULT_TSNE_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.perplexity) || params.perplexity < 2 || params.perplexity > 100) {
      return 'Perplexity must be between 2 and 100 (recommended 5–100).';
    }
    if (!Number.isFinite(params.iterations) || params.iterations < 50 || params.iterations > 5000) {
      return 'Iterations must be between 50 and 5000.';
    }
    if (params.learningRate !== 'auto' && (!Number.isFinite(params.learningRate) || params.learningRate <= 0)) {
      return 'Learning rate must be "auto" or a positive number.';
    }
    if (!Number.isFinite(params.earlyExaggeration) || params.earlyExaggeration < 1 || params.earlyExaggeration > 50) {
      return 'Early exaggeration must be between 1 and 50.';
    }
    if (params.dims !== 2 && params.dims !== 3) {
      return 'Output dimensions must be 2 or 3.';
    }
    if (!Number.isFinite(params.theta) || params.theta < 0 || params.theta > 1) {
      return 'Barnes-Hut theta must be between 0 (exact) and 1.';
    }
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 2) {
      return 't-SNE requires at least 2 feature channels.';
    }
    if (ctx?.nEvents !== undefined && ctx.nEvents < 6) {
      return 't-SNE requires at least 6 events.';
    }
    return null;
  },

  run(input: HighDimInput, rawParams: TsneParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    checkHighDimAbort(signal);
    const t0 = performance.now();
    const params: TsneParams = { ...DEFAULT_TSNE_PARAMS, ...rawParams };
    const err = tsneAlgorithm.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
    if (err) throw new Error(err);

    const warnings: string[] = [TSNE_QUANTITATIVE_DISCLAIMER];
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
        `Input (${nTotal.toLocaleString()} events) exceeded t-SNE cap (${maxEvents.toLocaleString()}); embedded ${nEmbed.toLocaleString()} seeded events${params.inferUnembedded ? ' and inferred remaining events via k=5 NN.' : '.'}`,
      );
    } else {
      nEmbed = nTotal;
      XEmbed = prepared.data;
    }

    const effPerp = Math.max(2, Math.min(params.perplexity, Math.floor((nEmbed - 1) / 3)));
    if (effPerp < params.perplexity - 0.5) {
      warnings.push(`Perplexity clamped from ${params.perplexity} to ${effPerp} for ${nEmbed} events.`);
    }

    // 1. High-D affinities P
    const aff = computePerplexityP(XEmbed, nEmbed, p, effPerp, {
      metric: input.metric,
      seed,
      progress,
      signal,
    });
    if (aff.knnApproximate && aff.knnRecall !== undefined && aff.knnRecall < 0.9) {
      warnings.push(`Approximate kNN recall measured at ${(aff.knnRecall * 100).toFixed(1)}% (< 90%).`);
    }

    // 2. Initialize embedding Y (nEmbed × dims)
    progress({ pct: 30, stage: `Initializing ${dims}D embedding (${params.init})` });
    let Y: Float64Array;
    const rng = createRng(seed ^ 0x2c1b3c6d);
    if (params.init === 'pca' && p >= dims) {
      Y = pcaInitEmbedding(XEmbed, nEmbed, p, dims, 1e-4);
    } else {
      Y = new Float64Array(nEmbed * dims);
      for (let i = 0; i < Y.length; i++) Y[i] = rng.nextGaussian() * 1e-4;
    }

    // 3. Optimization loop (exact or Barnes-Hut)
    const maxIters = Math.max(50, Math.round(params.iterations));
    const earlyExag = Math.max(1, params.earlyExaggeration);
    const earlyExagIters = Math.max(0, Math.min(maxIters, Math.round(params.earlyExagIters)));
    const eta =
      params.learningRate === 'auto'
        ? Math.max(200, nEmbed / earlyExag / 4)
        : Math.max(1, params.learningRate);

    const useBH = params.theta > 0 && nEmbed > 600;
    const tree = useBH ? new BarnesHutTree(nEmbed, dims) : null;

    const grad = new Float64Array(nEmbed * dims);
    const negF = new Float64Array(nEmbed * dims);
    const vel = new Float64Array(nEmbed * dims);
    const gains = new Float64Array(nEmbed * dims);
    gains.fill(1.0);

    const klCurve: { iter: number; kl: number }[] = [];
    let finalKl = 0;
    let prevKl = Infinity;
    let stableCount = 0;
    let earlyStopped = false;
    let itersRun = 0;
    const reportEvery = 25;
    const { edgeU, edgeV, edgeP, edgeCount } = aff;

    for (let iter = 1; iter <= maxIters; iter++) {
      checkHighDimAbort(signal);
      itersRun = iter;

      const alpha = iter <= earlyExagIters ? earlyExag : 1.0;
      const mom = iter <= earlyExagIters ? 0.5 : 0.8;

      grad.fill(0);
      let Z = 0;

      if (useBH && tree) {
        // O(n log n) repulsion via Barnes-Hut
        tree.build(Y, nEmbed);
        Z = tree.computeRepulsion(Y, nEmbed, params.theta, negF);
      } else {
        // Exact O(n^2) repulsion
        negF.fill(0);
        if (dims === 2) {
          for (let i = 0; i < nEmbed; i++) {
            const ix = Y[i * 2];
            const iy = Y[i * 2 + 1];
            for (let j = i + 1; j < nEmbed; j++) {
              const dx = ix - Y[j * 2];
              const dy = iy - Y[j * 2 + 1];
              const w = 1 / (1 + dx * dx + dy * dy);
              Z += 2 * w;
              const ww = w * w;
              const fx = ww * dx;
              const fy = ww * dy;
              negF[i * 2] += fx;
              negF[i * 2 + 1] += fy;
              negF[j * 2] -= fx;
              negF[j * 2 + 1] -= fy;
            }
          }
        } else {
          for (let i = 0; i < nEmbed; i++) {
            const ix = Y[i * 3];
            const iy = Y[i * 3 + 1];
            const iz = Y[i * 3 + 2];
            for (let j = i + 1; j < nEmbed; j++) {
              const dx = ix - Y[j * 3];
              const dy = iy - Y[j * 3 + 1];
              const dz = iz - Y[j * 3 + 2];
              const w = 1 / (1 + dx * dx + dy * dy + dz * dz);
              Z += 2 * w;
              const ww = w * w;
              const fx = ww * dx;
              const fy = ww * dy;
              const fz = ww * dz;
              negF[i * 3] += fx;
              negF[i * 3 + 1] += fy;
              negF[i * 3 + 2] += fz;
              negF[j * 3] -= fx;
              negF[j * 3 + 1] -= fy;
              negF[j * 3 + 2] -= fz;
            }
          }
        }
        Z = Math.max(Z, 1e-12);
      }

      // Attractive forces & KL(P || Q) over sparse symmetric edges
      const needKl =
        iter === 1 || iter === maxIters || iter % reportEvery === 0 || iter > earlyExagIters;
      let kl = 0;
      const invZ = 1 / Z;
      const fourAlpha = 4 * alpha;

      if (dims === 2) {
        for (let e = 0; e < edgeCount; e++) {
          const u = edgeU[e];
          const v = edgeV[e];
          const pij = edgeP[e];
          const u2 = u * 2;
          const v2 = v * 2;
          const dx = Y[u2] - Y[v2];
          const dy = Y[u2 + 1] - Y[v2 + 1];
          const w = 1 / (1 + dx * dx + dy * dy);
          const mult = fourAlpha * pij * w;
          grad[u2] += mult * dx;
          grad[u2 + 1] += mult * dy;
          grad[v2] -= mult * dx;
          grad[v2 + 1] -= mult * dy;
          if (needKl) {
            const qij = Math.max(w * invZ, 1e-12);
            kl += 2 * pij * Math.log(Math.max(pij, 1e-12) / qij);
          }
        }
      } else {
        for (let e = 0; e < edgeCount; e++) {
          const u = edgeU[e];
          const v = edgeV[e];
          const pij = edgeP[e];
          const u3 = u * 3;
          const v3 = v * 3;
          const dx = Y[u3] - Y[v3];
          const dy = Y[u3 + 1] - Y[v3 + 1];
          const dz = Y[u3 + 2] - Y[v3 + 2];
          const w = 1 / (1 + dx * dx + dy * dy + dz * dz);
          const mult = fourAlpha * pij * w;
          grad[u3] += mult * dx;
          grad[u3 + 1] += mult * dy;
          grad[u3 + 2] += mult * dz;
          grad[v3] -= mult * dx;
          grad[v3 + 1] -= mult * dy;
          grad[v3 + 2] -= mult * dz;
          if (needKl) {
            const qij = Math.max(w * invZ, 1e-12);
            kl += 2 * pij * Math.log(Math.max(pij, 1e-12) / qij);
          }
        }
      }

      // Combine attractive - 4/Z * repulsive, apply Jacobs adaptive gains & momentum
      const repScale = 4 * invZ;
      for (let i = 0; i < Y.length; i++) {
        const g = grad[i] - repScale * negF[i];
        // Jacobs adaptive gain: step direction is -g; agrees with vel when g * vel < 0
        const agrees = (g < 0 && vel[i] > 0) || (g > 0 && vel[i] < 0);
        const nextGain = agrees ? gains[i] + 0.2 : Math.max(0.01, gains[i] * 0.8);
        gains[i] = nextGain;
        const vNext = mom * vel[i] - eta * nextGain * g;
        vel[i] = vNext;
        Y[i] += vNext;
      }

      // Recenter Y to zero mean
      for (let d = 0; d < dims; d++) {
        let sum = 0;
        for (let i = 0; i < nEmbed; i++) sum += Y[i * dims + d];
        const mean = sum / nEmbed;
        for (let i = 0; i < nEmbed; i++) Y[i * dims + d] -= mean;
      }

      if (needKl) {
        finalKl = kl;
        if (iter > earlyExagIters) {
          if (Math.abs(kl - prevKl) < 1e-7) {
            stableCount++;
            if (stableCount >= 50) {
              earlyStopped = true;
              klCurve.push({ iter, kl });
              break;
            }
          } else {
            stableCount = 0;
          }
          prevKl = kl;
        }
      }

      if (iter === 1 || iter === maxIters || iter % reportEvery === 0) {
        klCurve.push({ iter, kl: finalKl });
        const pct = 30 + Math.round((iter / maxIters) * (downsampled && params.inferUnembedded ? 60 : 68));
        progress({
          pct,
          stage: `t-SNE iter ${iter}/${maxIters} · KL=${finalKl.toFixed(4)}${iter <= earlyExagIters ? ' (exag)' : ''}`,
          iteration: iter,
          totalIterations: maxIters,
          kl: finalKl,
          preview2d: makePreview2d(Y, nEmbed, dims, 3500),
        });
      }
    }

    // 4. Assemble derived channels (with optional k=5 NN inference for unembedded events)
    const prefix = params.prefix.trim() || 'tSNE';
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

    const summary: TsneSummary = {
      kind: 'tsne',
      dims,
      perplexity: effPerp,
      maxPerplexityError: aff.maxPerplexityError,
      iterationsRun: itersRun,
      maxIterations: maxIters,
      earlyStopped,
      learningRate: eta,
      earlyExaggeration: earlyExag,
      theta: useBH ? params.theta : 0,
      init: params.init,
      finalKl,
      klCurve,
      nEmbedded: nEmbed,
      nInferred,
      knnApproximate: aff.knnApproximate,
      ...(aff.knnRecall !== undefined ? { knnRecall: aff.knnRecall } : {}),
      disclaimer: TSNE_QUANTITATIVE_DISCLAIMER,
    };

    progress({
      pct: 100,
      stage: 't-SNE complete',
      iteration: itersRun,
      totalIterations: maxIters,
      kl: finalKl,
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
