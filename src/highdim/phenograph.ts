// SPDX-License-Identifier: AGPL-3.0-only
// PhenoGraph-style clustering: kNN graph -> Jaccard similarity weights -> multi-level Louvain
// modularity optimization (with Reichardt-Bornholdt resolution parameter gamma) + k=5 NN vote inference.
//
// References:
//   Levine et al. (2015) Cell 162(1):184-197 (PhenoGraph)
//   Blondel et al. (2008) J Stat Mech P10008 (Louvain method)
import { computeClusterTable, inferLabelsByKnnVote } from './clusterUtils';
import { findKnn } from './knn';
import { prepareMatrix } from './prep';
import { createRng, seededSampleIndices } from './rng';
import {
  checkHighDimAbort,
  type DerivedChannelOutput,
  type DerivedResult,
  type HighDimAlgorithm,
  type HighDimInput,
  type PhenoGraphSummary,
  type ProgressCallback,
} from './types';

export interface PhenoGraphParams extends Record<string, unknown> {
  /** Number of nearest neighbours for kNN & Jaccard graph (default 30, range 5–200). */
  k: number;
  /** Louvain resolution parameter gamma (default 1.0; higher -> finer clusters, lower -> coarser). */
  resolution: number;
  /** Cap on directly clustered events before automatic downsampling (default 100,000). */
  maxEvents: number;
  /** If downsampled due to maxEvents, infer cluster labels for remaining events via k=5 NN vote (default true). */
  inferUnclustered: boolean;
  /** Output channel name (default 'PhenoGraph_cluster'). */
  channelName: string;
  /** Deterministic PRNG seed (default 42). */
  seed: number;
}

export const DEFAULT_PHENOGRAPH_PARAMS: PhenoGraphParams = {
  k: 30,
  resolution: 1.0,
  maxEvents: 100_000,
  inferUnclustered: true,
  channelName: 'PhenoGraph_cluster',
  seed: 42,
};

interface WeightedCsrGraph {
  n: number;
  rowPtr: Int32Array;
  colIdx: Int32Array;
  weights: Float64Array;
  /** Self-loop weight per vertex (0 at level 0, aggregated intra-community weights on coarser levels). */
  selfLoop: Float64Array;
  /** Total incident weight per vertex (including self-loop): k_i = sum_j A_ij. */
  degree: Float64Array;
  /** Sum of all vertex degrees = 2m. */
  twoM: number;
}

/** Build symmetric Jaccard-weighted CSR graph from kNN indices (Levine et al., 2015). */
function buildJaccardGraph(indices: Int32Array, n: number, k: number, signal?: AbortSignal): WeightedCsrGraph {
  // Sort each node's kNN list once for O(k) two-pointer set intersection
  const sortedNb = new Int32Array(n * k);
  const rowLengths = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const base = i * k;
    let cnt = 0;
    for (let m = 0; m < k; m++) {
      const nb = indices[base + m];
      if (nb >= 0 && nb !== i) sortedNb[base + cnt++] = nb;
    }
    sortedNb.subarray(base, base + cnt).sort();
    rowLengths[i] = cnt;
  }

  const intersectionSize = (u: number, v: number): number => {
    const uBase = u * k;
    const vBase = v * k;
    const uEnd = uBase + rowLengths[u];
    const vEnd = vBase + rowLengths[v];
    let pu = uBase;
    let pv = vBase;
    let shared = 0;
    while (pu < uEnd && pv < vEnd) {
      const a = sortedNb[pu];
      const b = sortedNb[pv];
      if (a === b) {
        shared++;
        pu++;
        pv++;
      } else if (a < b) {
        pu++;
      } else {
        pv++;
      }
    }
    return shared;
  };

  // Evaluate Jaccard over all undirected kNN edges (u < v)
  const edgeMap = new Map<number, number>();
  const degCheck = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    if ((i & 511) === 0) checkHighDimAbort(signal);
    const base = i * k;
    const len = rowLengths[i];
    for (let m = 0; m < len; m++) {
      const j = sortedNb[base + m];
      const u = i < j ? i : j;
      const v = i < j ? j : i;
      const key = u * n + v;
      if (edgeMap.has(key)) continue;
      const shared = intersectionSize(u, v);
      if (shared > 0) {
        const union = rowLengths[u] + rowLengths[v] - shared;
        const w = union > 0 ? shared / union : 0;
        if (w > 0) {
          edgeMap.set(key, w);
          degCheck[u] = 1;
          degCheck[v] = 1;
        }
      }
    }
  }

  // Ensure no vertex is completely isolated by connecting it to its nearest neighbour with minimal Jaccard weight
  const fallbackW = 1 / Math.max(2, 2 * k);
  for (let i = 0; i < n; i++) {
    if (degCheck[i]) continue;
    const nb = indices[i * k];
    if (nb >= 0 && nb !== i) {
      const u = i < nb ? i : nb;
      const v = i < nb ? nb : i;
      const key = u * n + v;
      if (!edgeMap.has(key)) edgeMap.set(key, fallbackW);
    }
  }

  // Convert undirected edge map into symmetric CSR (both u->v and v->u)
  const rowPtr = new Int32Array(n + 1);
  for (const key of edgeMap.keys()) {
    const u = Math.floor(key / n);
    const v = key - u * n;
    rowPtr[u + 1]++;
    rowPtr[v + 1]++;
  }
  for (let i = 0; i < n; i++) rowPtr[i + 1] += rowPtr[i];

  const nnz = rowPtr[n];
  const colIdx = new Int32Array(nnz);
  const weights = new Float64Array(nnz);
  const cursor = rowPtr.slice();
  const degree = new Float64Array(n);

  for (const [key, w] of edgeMap) {
    const u = Math.floor(key / n);
    const v = key - u * n;
    const pu = cursor[u]++;
    colIdx[pu] = v;
    weights[pu] = w;
    degree[u] += w;
    const pv = cursor[v]++;
    colIdx[pv] = u;
    weights[pv] = w;
    degree[v] += w;
  }

  let twoM = 0;
  for (let i = 0; i < n; i++) twoM += degree[i];

  return {
    n,
    rowPtr,
    colIdx,
    weights,
    selfLoop: new Float64Array(n),
    degree,
    twoM,
  };
}

/** Compute exact Newman-Girvan / Reichardt-Bornholdt modularity Q on a CSR graph. */
function computeModularity(g: WeightedCsrGraph, comm: Int32Array, gamma: number): number {
  if (g.twoM <= 0) return 0;
  let maxC = 0;
  for (let i = 0; i < g.n; i++) if (comm[i] > maxC) maxC = comm[i];
  const totDeg = new Float64Array(maxC + 1);
  let internalW = 0;

  for (let u = 0; u < g.n; u++) {
    const cu = comm[u];
    totDeg[cu] += g.degree[u];
    internalW += g.selfLoop[u];
    const start = g.rowPtr[u];
    const end = g.rowPtr[u + 1];
    for (let e = start; e < end; e++) {
      if (comm[g.colIdx[e]] === cu) internalW += g.weights[e];
    }
  }

  let penalty = 0;
  for (let c = 0; c <= maxC; c++) {
    const d = totDeg[c];
    penalty += d * d;
  }
  return internalW / g.twoM - gamma * (penalty / (g.twoM * g.twoM));
}

/** Multi-level Louvain modularity maximization (Blondel et al. 2008). */
export function runLouvain(
  baseGraph: WeightedCsrGraph,
  gamma: number,
  seed: number,
  signal?: AbortSignal,
): { communities: Int32Array; nClusters: number; modularity: number } {
  const n0 = baseGraph.n;
  if (n0 === 0 || baseGraph.twoM <= 0) {
    return { communities: new Int32Array(n0), nClusters: n0 > 0 ? 1 : 0, modularity: 0 };
  }

  const rng = createRng(seed ^ 0x3c6ef372);
  let g = baseGraph;
  // Mapping from original vertex i -> current super-node in `g`
  const globalComm = new Int32Array(n0);
  for (let i = 0; i < n0; i++) globalComm[i] = i;

  for (let level = 0; level < 16; level++) {
    checkHighDimAbort(signal);
    const n = g.n;
    const comm = new Int32Array(n);
    const sigmaTot = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      comm[i] = i;
      sigmaTot[i] = g.degree[i];
    }

    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;

    // Reusable per-vertex neighbour-community accumulator (stamp-based, O(deg(u)) zero-alloc)
    const commWeight = new Float64Array(n);
    const commStamp = new Int32Array(n);
    const touched: number[] = [];
    let stamp = 0;

    let anyLevelMove = false;
    const invTwoM = 1 / Math.max(g.twoM, 1e-12);

    // Phase 1: Local greedy modularity moves
    for (let pass = 0; pass < 35; pass++) {
      checkHighDimAbort(signal);
      // Seeded Fisher-Yates shuffle of vertex visit order
      for (let i = n - 1; i > 0; i--) {
        const j = rng.nextInt(i + 1);
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
      }

      let moves = 0;
      for (let oi = 0; oi < n; oi++) {
        const u = order[oi];
        const curC = comm[u];
        const ku = g.degree[u];
        if (ku <= 0) continue;

        // Remove u from curC
        sigmaTot[curC] -= ku;

        // Accumulate edge weights from u to each neighbouring community
        stamp++;
        touched.length = 0;
        const start = g.rowPtr[u];
        const end = g.rowPtr[u + 1];
        for (let e = start; e < end; e++) {
          const v = g.colIdx[e];
          if (v === u) continue;
          const cv = comm[v];
          if (commStamp[cv] !== stamp) {
            commStamp[cv] = stamp;
            commWeight[cv] = g.weights[e];
            touched.push(cv);
          } else {
            commWeight[cv] += g.weights[e];
          }
        }

        // Always consider staying in curC
        if (commStamp[curC] !== stamp) {
          commStamp[curC] = stamp;
          commWeight[curC] = 0;
          touched.push(curC);
        }

        const curScore = commWeight[curC] - gamma * ku * sigmaTot[curC] * invTwoM;
        let bestC = curC;
        let bestScore = curScore;

        for (let t = 0; t < touched.length; t++) {
          const c = touched[t];
          if (c === curC) continue;
          const score = commWeight[c] - gamma * ku * sigmaTot[c] * invTwoM;
          if (score > bestScore + 1e-12) {
            bestScore = score;
            bestC = c;
          }
        }

        comm[u] = bestC;
        sigmaTot[bestC] += ku;
        if (bestC !== curC) {
          moves++;
          anyLevelMove = true;
        }
      }

      if (moves === 0) break;
    }

    if (!anyLevelMove) break;

    // Renumber non-empty communities 0..C-1
    const remap = new Int32Array(n);
    remap.fill(-1);
    let nComms = 0;
    for (let i = 0; i < n; i++) {
      const c = comm[i];
      if (remap[c] < 0) remap[c] = nComms++;
      comm[i] = remap[c];
    }

    // Update global vertex -> community mapping
    for (let i = 0; i < n0; i++) globalComm[i] = comm[globalComm[i]];
    if (nComms >= n) break;

    // Phase 2: Coarsen graph into `nComms` super-nodes
    const coarseSelf = new Float64Array(nComms);
    const coarseEdges = new Map<number, number>();
    const coarseDeg = new Float64Array(nComms);

    for (let u = 0; u < n; u++) {
      const cu = comm[u];
      coarseSelf[cu] += g.selfLoop[u];
      coarseDeg[cu] += g.degree[u];
      const start = g.rowPtr[u];
      const end = g.rowPtr[u + 1];
      for (let e = start; e < end; e++) {
        const v = g.colIdx[e];
        const w = g.weights[e];
        const cv = comm[v];
        if (cu === cv) {
          coarseSelf[cu] += w;
        } else if (cu < cv) {
          const key = cu * nComms + cv;
          coarseEdges.set(key, (coarseEdges.get(key) ?? 0) + w);
        }
      }
    }

    const rowPtr = new Int32Array(nComms + 1);
    for (const key of coarseEdges.keys()) {
      const a = Math.floor(key / nComms);
      const b = key - a * nComms;
      rowPtr[a + 1]++;
      rowPtr[b + 1]++;
    }
    for (let i = 0; i < nComms; i++) rowPtr[i + 1] += rowPtr[i];
    const nnz = rowPtr[nComms];
    const colIdx = new Int32Array(nnz);
    const weights = new Float64Array(nnz);
    const cursor = rowPtr.slice();
    for (const [key, w] of coarseEdges) {
      const a = Math.floor(key / nComms);
      const b = key - a * nComms;
      const pa = cursor[a]++;
      colIdx[pa] = b;
      weights[pa] = w;
      const pb = cursor[b]++;
      colIdx[pb] = a;
      weights[pb] = w;
    }

    g = {
      n: nComms,
      rowPtr,
      colIdx,
      weights,
      selfLoop: coarseSelf,
      degree: coarseDeg,
      twoM: g.twoM,
    };
  }

  // Compact & sort final communities 0..C-1 by descending cluster size
  const countsMap = new Map<number, number>();
  for (let i = 0; i < n0; i++) countsMap.set(globalComm[i], (countsMap.get(globalComm[i]) ?? 0) + 1);
  const sortedComms = [...countsMap.entries()].sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]));
  const finalRemap = new Map<number, number>();
  sortedComms.forEach(([oldId], idx) => finalRemap.set(oldId, idx));
  const communities = new Int32Array(n0);
  for (let i = 0; i < n0; i++) communities[i] = finalRemap.get(globalComm[i])!;

  const modularity = computeModularity(baseGraph, communities, gamma);
  return { communities, nClusters: sortedComms.length, modularity };
}

export const phenographAlgorithm: HighDimAlgorithm<PhenoGraphParams> = {
  id: 'phenograph',
  name: 'PhenoGraph',
  category: 'cluster',
  version: '1.0.0',
  description:
    'kNN Jaccard-weighted similarity graph with multi-level Louvain community detection and resolution control (Levine et al., 2015).',
  defaultParams: DEFAULT_PHENOGRAPH_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.k) || params.k < 3 || params.k > 200) {
      return 'k must be between 3 and 200 (default 30).';
    }
    if (!Number.isFinite(params.resolution) || params.resolution <= 0 || params.resolution > 10) {
      return 'Resolution gamma must be between 0.05 and 10.';
    }
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 2) {
      return 'PhenoGraph requires at least 2 feature channels.';
    }
    if (ctx?.nEvents !== undefined && ctx.nEvents < 6) {
      return 'PhenoGraph requires at least 6 events.';
    }
    return null;
  },

  run(input: HighDimInput, rawParams: PhenoGraphParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    checkHighDimAbort(signal);
    const t0 = performance.now();
    const params: PhenoGraphParams = { ...DEFAULT_PHENOGRAPH_PARAMS, ...rawParams };
    const err = phenographAlgorithm.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
    if (err) throw new Error(err);

    const warnings: string[] = [];
    const nTotal = input.nEvents;
    const p = input.channels.length;
    const seed = Math.trunc(params.seed);

    progress({ pct: 3, stage: 'Preparing feature matrix' });
    const prepared = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
    checkHighDimAbort(signal);

    // Optional downsampling cap for massive datasets
    const maxEvents = Math.max(20, Math.floor(params.maxEvents || 100_000));
    const downsampled = nTotal > maxEvents;
    let refIndices: Int32Array | null = null;
    let XSub: Float32Array;
    let nSub: number;

    if (downsampled) {
      nSub = maxEvents;
      refIndices = seededSampleIndices(nTotal, nSub, seed, true);
      XSub = new Float32Array(nSub * p);
      for (let i = 0; i < nSub; i++) {
        const srcOff = refIndices[i] * p;
        XSub.set(prepared.data.subarray(srcOff, srcOff + p), i * p);
      }
      warnings.push(
        `Input (${nTotal.toLocaleString()} events) exceeded PhenoGraph cap (${maxEvents.toLocaleString()}); clustered ${nSub.toLocaleString()} seeded events${params.inferUnclustered ? ' and inferred remaining labels via k=5 NN vote.' : '.'}`,
      );
    } else {
      nSub = nTotal;
      XSub = prepared.data;
    }

    const effK = Math.max(3, Math.min(Math.round(params.k), nSub - 1));
    if (effK < params.k) {
      warnings.push(`k clamped from ${params.k} to ${effK} for ${nSub} events.`);
    }

    // 1. kNN graph
    const knn = findKnn(XSub, nSub, p, effK, {
      metric: input.metric,
      seed,
      progress: (u) => progress({ pct: 6 + Math.round(u.pct * 0.42), stage: u.stage }),
      signal,
    });
    if (knn.approximate && knn.measuredRecall !== undefined && knn.measuredRecall < 0.9) {
      warnings.push(`Approximate kNN recall measured at ${(knn.measuredRecall * 100).toFixed(1)}% (< 90%).`);
    }

    // 2. Jaccard similarity graph
    progress({ pct: 52, stage: 'Building Jaccard similarity graph' });
    const jaccardGraph = buildJaccardGraph(knn.indices, nSub, knn.k, signal);

    // 3. Multi-level Louvain modularity optimization
    progress({ pct: 68, stage: `Running Louvain community detection (γ=${params.resolution})` });
    const louvain = runLouvain(jaccardGraph, params.resolution, seed, signal);

    // Convert to 1-based labels
    const refLabels = new Int32Array(nSub);
    for (let i = 0; i < nSub; i++) refLabels[i] = louvain.communities[i] + 1;

    // 4. Assemble full output channels (with optional k=5 NN vote inference)
    const chanName = params.channelName.trim() || 'PhenoGraph_cluster';
    const channels: DerivedChannelOutput[] = [];
    let fullClusterCol: Float32Array;
    let nInferred = 0;

    if (downsampled && refIndices) {
      if (params.inferUnclustered) {
        const inf = inferLabelsByKnnVote(prepared.data, nTotal, p, refIndices, refLabels, {
          k: 5,
          metric: input.metric,
          seed,
          progress,
          signal,
        });
        nInferred = inf.nInferred;
        fullClusterCol = new Float32Array(nTotal);
        for (let i = 0; i < nTotal; i++) fullClusterCol[i] = inf.fullLabels[i];
        channels.push({
          name: chanName,
          label: `PhenoGraph Cluster (1–${louvain.nClusters})`,
          values: fullClusterCol,
          range: louvain.nClusters + 1,
          categorical: true,
          inferred: true,
        });
        channels.push({
          name: `${chanName}_inferred`,
          label: `PhenoGraph Inferred (0=computed, 1=inferred)`,
          values: inf.inferredFlag,
          range: 2,
          categorical: true,
        });
      } else {
        fullClusterCol = new Float32Array(nTotal);
        fullClusterCol.fill(NaN);
        for (let i = 0; i < nSub; i++) fullClusterCol[refIndices[i]] = refLabels[i];
        channels.push({
          name: chanName,
          label: `PhenoGraph Cluster (1–${louvain.nClusters})`,
          values: fullClusterCol,
          range: louvain.nClusters + 1,
          categorical: true,
        });
      }
    } else {
      fullClusterCol = new Float32Array(nTotal);
      for (let i = 0; i < nTotal; i++) fullClusterCol[i] = refLabels[i];
      channels.push({
        name: chanName,
        label: `PhenoGraph Cluster (1–${louvain.nClusters})`,
        values: fullClusterCol,
        range: louvain.nClusters + 1,
        categorical: true,
      });
    }

    progress({ pct: 95, stage: 'Summarizing cluster abundance & expression' });
    const clusters = computeClusterTable(
      prepared.data,
      nTotal,
      p,
      fullClusterCol,
      louvain.nClusters,
      'Cluster',
      input.sampleIds,
      input.sampleNames,
    );

    const summary: PhenoGraphSummary = {
      kind: 'phenograph',
      k: effK,
      resolution: params.resolution,
      modularity: louvain.modularity,
      nClusters: louvain.nClusters,
      channels: [...input.channels],
      clusters,
      ...(input.sampleNames ? { sampleNames: [...input.sampleNames] } : {}),
      clusterChannel: chanName,
      nClustered: nSub,
      nInferred,
      knnApproximate: knn.approximate,
      ...(knn.measuredRecall !== undefined ? { knnRecall: knn.measuredRecall } : {}),
    };

    progress({ pct: 100, stage: 'PhenoGraph complete' });
    return {
      channels,
      summary,
      warnings,
      elapsedMs: performance.now() - t0,
    };
  },
};
