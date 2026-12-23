// SPDX-License-Identifier: AGPL-3.0-only
// k-means clustering: seeded k-means++ initialization (Arthur & Vassilvitskii 2007),
// Lloyd's algorithm with empty-cluster recovery, best-of-nInit restarts (default 10),
// and exact nearest-centroid assignment for extending to unselected events.
import { computeClusterTable } from './clusterUtils';
import { prepareMatrix } from './prep';
import { createRng } from './rng';
import {
  checkHighDimAbort,
  type DerivedResult,
  type HighDimAlgorithm,
  type HighDimInput,
  type KMeansSummary,
  type ProgressCallback,
} from './types';

export interface KMeansParams extends Record<string, unknown> {
  /** Number of clusters k (2..100, default 10). */
  k: number;
  /** Number of independent k-means++ restarts, keeping lowest inertia (default 10). */
  nInit: number;
  /** Maximum Lloyd iterations per restart (default 100). */
  maxIter: number;
  /** Output channel name (default 'kmeans_cluster'). */
  channelName: string;
  /** Deterministic PRNG seed (default 42). */
  seed: number;
}

export const DEFAULT_KMEANS_PARAMS: KMeansParams = {
  k: 10,
  nInit: 10,
  maxIter: 100,
  channelName: 'kmeans_cluster',
  seed: 42,
};

/** Assign every row of X (n × p) to its nearest centroid (1-based cluster ID in 1..k). */
export function assignToNearestCentroid(
  X: Float32Array,
  n: number,
  p: number,
  centroids: number[][],
): Float32Array {
  const k = centroids.length;
  const flatC = new Float64Array(k * p);
  for (let c = 0; c < k; c++) {
    for (let j = 0; j < p; j++) flatC[c * p + j] = centroids[c][j];
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const xOff = i * p;
    let bestC = 0;
    let bestD = Infinity;
    for (let c = 0; c < k; c++) {
      const cOff = c * p;
      let ds = 0;
      for (let j = 0; j < p; j++) {
        const diff = X[xOff + j] - flatC[cOff + j];
        ds += diff * diff;
        if (ds >= bestD) break;
      }
      if (ds < bestD) {
        bestD = ds;
        bestC = c;
      }
    }
    out[i] = bestC + 1;
  }
  return out;
}

function runOneKMeans(
  X: Float32Array,
  n: number,
  p: number,
  k: number,
  maxIter: number,
  seed: number,
  signal?: AbortSignal,
): { centroids: Float64Array; labels: Int32Array; inertia: number; iters: number } {
  const rng = createRng(seed);
  const centroids = new Float64Array(k * p);
  const minDistSq = new Float64Array(n);
  minDistSq.fill(Infinity);

  // 1. k-means++ initialization
  const first = rng.nextInt(n);
  for (let j = 0; j < p; j++) centroids[j] = X[first * p + j];

  for (let c = 1; c < k; c++) {
    checkHighDimAbort(signal);
    const prevOff = (c - 1) * p;
    let totalSq = 0;
    for (let i = 0; i < n; i++) {
      const xOff = i * p;
      let ds = 0;
      for (let j = 0; j < p; j++) {
        const diff = X[xOff + j] - centroids[prevOff + j];
        ds += diff * diff;
      }
      if (ds < minDistSq[i]) minDistSq[i] = ds;
      totalSq += minDistSq[i];
    }

    let chosen = rng.nextInt(n);
    if (totalSq > 1e-18) {
      const r = rng.next() * totalSq;
      let acc = 0;
      chosen = n - 1;
      for (let i = 0; i < n; i++) {
        acc += minDistSq[i];
        if (acc >= r) {
          chosen = i;
          break;
        }
      }
    }
    const cOff = c * p;
    const xOff = chosen * p;
    for (let j = 0; j < p; j++) centroids[cOff + j] = X[xOff + j];
  }

  // 2. Lloyd iterations
  const labels = new Int32Array(n);
  labels.fill(-1);
  const pointDistSq = new Float64Array(n);
  const sums = new Float64Array(k * p);
  const counts = new Int32Array(k);
  let inertia = Infinity;
  let iters = 0;

  for (let it = 1; it <= maxIter; it++) {
    if ((it & 3) === 0) checkHighDimAbort(signal);
    iters = it;
    let changed = 0;
    inertia = 0;
    sums.fill(0);
    counts.fill(0);

    for (let i = 0; i < n; i++) {
      const xOff = i * p;
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        const cOff = c * p;
        let ds = 0;
        for (let j = 0; j < p; j++) {
          const diff = X[xOff + j] - centroids[cOff + j];
          ds += diff * diff;
          if (ds >= bestD) break;
        }
        if (ds < bestD) {
          bestD = ds;
          bestC = c;
        }
      }
      if (labels[i] !== bestC) {
        labels[i] = bestC;
        changed++;
      }
      pointDistSq[i] = bestD;
      inertia += bestD;
      counts[bestC]++;
      const sOff = bestC * p;
      for (let j = 0; j < p; j++) sums[sOff + j] += X[xOff + j];
    }

    // Recompute centroids + recover any empty cluster using farthest event
    let maxShiftSq = 0;
    for (let c = 0; c < k; c++) {
      const cOff = c * p;
      const cnt = counts[c];
      if (cnt === 0) {
        let farIdx = 0;
        let farD = -1;
        for (let i = 0; i < n; i++) {
          if (pointDistSq[i] > farD) {
            farD = pointDistSq[i];
            farIdx = i;
          }
        }
        pointDistSq[farIdx] = 0;
        for (let j = 0; j < p; j++) centroids[cOff + j] = X[farIdx * p + j];
        changed++;
      } else {
        const inv = 1 / cnt;
        let shiftSq = 0;
        for (let j = 0; j < p; j++) {
          const nextV = sums[cOff + j] * inv;
          const diff = nextV - centroids[cOff + j];
          shiftSq += diff * diff;
          centroids[cOff + j] = nextV;
        }
        if (shiftSq > maxShiftSq) maxShiftSq = shiftSq;
      }
    }

    if (changed === 0 || maxShiftSq < 1e-10) break;
  }

  return { centroids, labels, inertia, iters };
}

export const kmeansAlgorithm: HighDimAlgorithm<KMeansParams> = {
  id: 'kmeans',
  name: 'k-means',
  category: 'cluster',
  version: '1.0.0',
  description: 'k-means++ initialization with Lloyd optimization and best-of-N restarts (minimizing within-cluster inertia).',
  defaultParams: DEFAULT_KMEANS_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.k) || params.k < 2 || params.k > 100) {
      return 'Number of clusters k must be between 2 and 100.';
    }
    if (!Number.isFinite(params.nInit) || params.nInit < 1 || params.nInit > 50) {
      return 'Number of restarts (nInit) must be between 1 and 50.';
    }
    if (!Number.isFinite(params.maxIter) || params.maxIter < 5 || params.maxIter > 1000) {
      return 'Max iterations must be between 5 and 1000.';
    }
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 1) {
      return 'k-means requires at least 1 feature channel.';
    }
    if (ctx?.nEvents !== undefined && ctx.nEvents < params.k) {
      return `k-means requires at least ${params.k} events for k=${params.k}.`;
    }
    return null;
  },

  run(input: HighDimInput, rawParams: KMeansParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    checkHighDimAbort(signal);
    const t0 = performance.now();
    const params: KMeansParams = { ...DEFAULT_KMEANS_PARAMS, ...rawParams };
    const err = kmeansAlgorithm.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
    if (err) throw new Error(err);

    const n = input.nEvents;
    const p = input.channels.length;
    const k = Math.round(params.k);
    const nInit = Math.round(params.nInit);
    const maxIter = Math.round(params.maxIter);
    const seed = Math.trunc(params.seed);

    progress({ pct: 4, stage: 'Preparing feature matrix' });
    const prepared = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
    checkHighDimAbort(signal);

    let best: ReturnType<typeof runOneKMeans> | null = null;
    for (let r = 0; r < nInit; r++) {
      checkHighDimAbort(signal);
      progress({
        pct: 8 + Math.round((r / nInit) * 80),
        stage: `k-means++ restart ${r + 1}/${nInit}`,
      });
      const res = runOneKMeans(prepared.data, n, p, k, maxIter, seed + r * 1009, signal);
      if (!best || res.inertia < best.inertia) best = res;
    }

    const chosen = best!;
    // Deterministically sort cluster IDs 1..k by descending event count (tie-break by centroid[0])
    const counts = new Int32Array(k);
    for (let i = 0; i < n; i++) counts[chosen.labels[i]]++;
    const order = Array.from({ length: k }, (_, c) => c).sort((a, b) => {
      if (counts[b] !== counts[a]) return counts[b] - counts[a];
      return chosen.centroids[a * p] - chosen.centroids[b * p];
    });
    const remap = new Int32Array(k);
    const orderedCentroids: number[][] = [];
    for (let newIdx = 0; newIdx < k; newIdx++) {
      const oldIdx = order[newIdx];
      remap[oldIdx] = newIdx + 1;
      const vec = new Array<number>(p);
      for (let j = 0; j < p; j++) vec[j] = chosen.centroids[oldIdx * p + j];
      orderedCentroids.push(vec);
    }

    const outCol = new Float32Array(n);
    for (let i = 0; i < n; i++) outCol[i] = remap[chosen.labels[i]];

    progress({ pct: 92, stage: 'Summarizing cluster expression & abundance' });
    const clusters = computeClusterTable(
      prepared.data,
      n,
      p,
      outCol,
      k,
      'Cluster',
      input.sampleIds,
      input.sampleNames,
    );

    const chanName = params.channelName.trim() || 'kmeans_cluster';
    const summary: KMeansSummary = {
      kind: 'kmeans',
      k,
      nInit,
      iterationsRun: chosen.iters,
      inertia: chosen.inertia,
      channels: [...input.channels],
      centroids: orderedCentroids,
      clusters,
      ...(input.sampleNames ? { sampleNames: [...input.sampleNames] } : {}),
      clusterChannel: chanName,
      inferredCount: 0,
    };

    progress({ pct: 100, stage: 'k-means complete' });
    return {
      channels: [
        {
          name: chanName,
          label: `k-means Cluster (1–${k})`,
          values: outCol,
          range: k + 1,
          categorical: true,
        },
      ],
      summary,
      warnings: [],
      elapsedMs: performance.now() - t0,
    };
  },
};
