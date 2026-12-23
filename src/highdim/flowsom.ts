// SPDX-License-Identifier: AGPL-3.0-only
// FlowSOM: Self-Organizing Map (SOM) + Prim Minimum Spanning Tree (MST) + Monti Consensus Metaclustering.
//
// References:
//   Van Gassen et al. (2015) Cytometry Part A 87(7):636-645 (FlowSOM)
//   Monti et al. (2003) Machine Learning 52:91-118 (Consensus Clustering)
import { agglomerativeAverageLinkage, computeClusterTable } from './clusterUtils';
import { prepareMatrix } from './prep';
import { createRng, seededSampleIndices } from './rng';
import {
  checkHighDimAbort,
  type DerivedResult,
  type FlowSomSummary,
  type HighDimAlgorithm,
  type HighDimInput,
  type MstEdge,
  type ProgressCallback,
} from './types';

export interface FlowSomParams extends Record<string, unknown> {
  /** SOM grid width (default 10). */
  gridX: number;
  /** SOM grid height (default 10). */
  gridY: number;
  /** Number of training passes over the dataset (default 10). */
  rlen: number;
  /** Target number of consensus metaclusters (default 10). */
  nMetaclusters: number;
  /** Number of 80%-subsampled consensus runs for Monti metaclustering (default 20). */
  consensusRuns: number;
  /** Initial SOM learning rate (default 0.05). */
  alphaStart: number;
  /** Final SOM learning rate (default 0.01). */
  alphaEnd: number;
  /** Channel prefix (default 'FlowSOM' -> FlowSOM_node, FlowSOM_metacluster). */
  prefix: string;
  /** Deterministic PRNG seed (default 42). */
  seed: number;
}

export const DEFAULT_FLOWSOM_PARAMS: FlowSomParams = {
  gridX: 10,
  gridY: 10,
  rlen: 10,
  nMetaclusters: 10,
  consensusRuns: 20,
  alphaStart: 0.05,
  alphaEnd: 0.01,
  prefix: 'FlowSOM',
  seed: 42,
};

/** Exact Prim Minimum Spanning Tree on an m × m symmetric distance matrix. Returns m - 1 edges. */
export function buildPrimMst(dist: Float64Array, m: number): MstEdge[] {
  if (m <= 1) return [];
  const inTree = new Uint8Array(m);
  const minDist = new Float64Array(m);
  const parent = new Int32Array(m);
  minDist.fill(Infinity);
  parent.fill(-1);
  minDist[0] = 0;

  const edges: MstEdge[] = [];
  for (let step = 0; step < m; step++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < m; i++) {
      if (!inTree[i] && minDist[i] < best) {
        best = minDist[i];
        u = i;
      }
    }
    if (u < 0) break;
    inTree[u] = 1;
    if (parent[u] >= 0) {
      edges.push({ u: parent[u], v: u, weight: best });
    }
    const rowOff = u * m;
    for (let v = 0; v < m; v++) {
      if (inTree[v]) continue;
      const w = dist[rowOff + v];
      if (w < minDist[v]) {
        minDist[v] = w;
        parent[v] = u;
      }
    }
  }
  return edges;
}

/**
 * Deterministic spring-force layout for the MST initialized on the SOM grid.
 * Produces clean 2D coordinates in [-1, 1] suitable for MST star-plot rendering.
 */
function layoutMst2d(m: number, gridX: number, gridY: number, edges: MstEdge[]): [number, number][] {
  const posX = new Float64Array(m);
  const posY = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const gx = i % gridX;
    const gy = Math.floor(i / gridX);
    posX[i] = gridX > 1 ? (gx / (gridX - 1)) * 2 - 1 : 0;
    posY[i] = gridY > 1 ? (gy / (gridY - 1)) * 2 - 1 : 0;
  }
  if (m <= 2 || edges.length === 0) {
    return Array.from({ length: m }, (_, i) => [posX[i], posY[i]]);
  }

  const area = 4.0;
  const kIdeal = Math.sqrt(area / m);
  const k2 = kIdeal * kIdeal;
  const dispX = new Float64Array(m);
  const dispY = new Float64Array(m);

  let temp = 0.25;
  const iters = 120;
  for (let it = 0; it < iters; it++) {
    dispX.fill(0);
    dispY.fill(0);

    // Repulsive forces between all node pairs
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        const dx = posX[i] - posX[j];
        const dy = posY[i] - posY[j];
        const d2 = dx * dx + dy * dy + 1e-6;
        const d = Math.sqrt(d2);
        const f = k2 / d;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        dispX[i] += fx;
        dispY[i] += fy;
        dispX[j] -= fx;
        dispY[j] -= fy;
      }
    }

    // Attractive forces along MST edges
    for (let e = 0; e < edges.length; e++) {
      const { u, v } = edges[e];
      const dx = posX[u] - posX[v];
      const dy = posY[u] - posY[v];
      const d = Math.sqrt(dx * dx + dy * dy) + 1e-6;
      const f = (d * d) / kIdeal;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      dispX[u] -= fx;
      dispY[u] -= fy;
      dispX[v] += fx;
      dispY[v] += fy;
    }

    for (let i = 0; i < m; i++) {
      const len = Math.sqrt(dispX[i] * dispX[i] + dispY[i] * dispY[i]) + 1e-6;
      const step = Math.min(len, temp);
      posX[i] += (dispX[i] / len) * step;
      posY[i] += (dispY[i] / len) * step;
    }
    temp *= 0.96;
  }

  // Normalize layout to [-1, 1] preserving aspect ratio
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < m; i++) {
    if (posX[i] < minX) minX = posX[i];
    if (posX[i] > maxX) maxX = posX[i];
    if (posY[i] < minY) minY = posY[i];
    if (posY[i] > maxY) maxY = posY[i];
  }
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const halfSpan = Math.max(0.5 * (maxX - minX), 0.5 * (maxY - minY), 1e-4);
  return Array.from({ length: m }, (_, i) => [(posX[i] - cx) / halfSpan, (posY[i] - cy) / halfSpan]);
}

/**
 * Monti et al. (2003) Consensus Clustering on m SOM nodes using 80% subsampling + UPGMA hierarchical clustering.
 * Returns 0-based metacluster assignment per SOM node (values in 0..k-1).
 */
function consensusMetacluster(
  nodeDist: Float64Array,
  m: number,
  k: number,
  nRuns: number,
  seed: number,
): Int32Array {
  if (m <= k) {
    const out = new Int32Array(m);
    for (let i = 0; i < m; i++) out[i] = i % k;
    return out;
  }

  const subSize = Math.max(k + 1, Math.min(m, Math.round(m * 0.8)));
  const coCluster = new Float64Array(m * m);
  const coSampled = new Float64Array(m * m);

  for (let run = 0; run < nRuns; run++) {
    const sub = seededSampleIndices(m, subSize, seed + run * 7919, true);
    const subDist = new Float64Array(subSize * subSize);
    for (let a = 0; a < subSize; a++) {
      const ua = sub[a];
      const uOff = ua * m;
      const sOff = a * subSize;
      for (let b = a + 1; b < subSize; b++) {
        const d = nodeDist[uOff + sub[b]];
        subDist[sOff + b] = d;
        subDist[b * subSize + a] = d;
      }
    }

    const { assignments } = agglomerativeAverageLinkage(subDist, subSize, k);
    for (let a = 0; a < subSize; a++) {
      const ua = sub[a];
      const ca = assignments[a];
      for (let b = a + 1; b < subSize; b++) {
        const ub = sub[b];
        const idxAB = ua * m + ub;
        const idxBA = ub * m + ua;
        coSampled[idxAB] += 1;
        coSampled[idxBA] += 1;
        if (ca === assignments[b]) {
          coCluster[idxAB] += 1;
          coCluster[idxBA] += 1;
        }
      }
    }
  }

  // Distance matrix = 1 - consensus probability
  const consDist = new Float64Array(m * m);
  for (let a = 0; a < m; a++) {
    for (let b = a + 1; b < m; b++) {
      const idx = a * m + b;
      const denom = coSampled[idx];
      const prob = denom > 0 ? coCluster[idx] / denom : 0;
      // Add tiny tie-breaker from normalized codebook distance to keep final UPGMA well-defined
      const d = 1 - prob + 1e-6 * nodeDist[idx];
      consDist[idx] = d;
      consDist[b * m + a] = d;
    }
  }

  return agglomerativeAverageLinkage(consDist, m, k).assignments;
}

/**
 * Exact Best-Matching-Unit (BMU) mapping of any feature matrix X (n × p) onto a trained FlowSOM codebook.
 * Returns 1-based `nodes` (1..M) and 1-based `metaclusters` (1..K).
 */
export function assignToFlowSomCodebook(
  X: Float32Array,
  n: number,
  p: number,
  codebook: number[][],
  nodeMetacluster: number[],
): { nodes: Float32Array; metaclusters: Float32Array } {
  const m = codebook.length;
  const flatW = new Float64Array(m * p);
  for (let c = 0; c < m; c++) {
    for (let j = 0; j < p; j++) flatW[c * p + j] = codebook[c][j];
  }
  const nodes = new Float32Array(n);
  const metaclusters = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const xOff = i * p;
    let best = 0;
    let bestD = Infinity;
    for (let c = 0; c < m; c++) {
      const wOff = c * p;
      let ds = 0;
      for (let j = 0; j < p; j++) {
        const diff = X[xOff + j] - flatW[wOff + j];
        ds += diff * diff;
        if (ds >= bestD) break;
      }
      if (ds < bestD) {
        bestD = ds;
        best = c;
      }
    }
    nodes[i] = best + 1;
    metaclusters[i] = nodeMetacluster[best];
  }
  return { nodes, metaclusters };
}

export const flowsomAlgorithm: HighDimAlgorithm<FlowSomParams> = {
  id: 'flowsom',
  name: 'FlowSOM',
  category: 'cluster',
  version: '1.0.0',
  description:
    'Self-Organizing Map (10×10 default), Prim Minimum Spanning Tree, and Monti consensus metaclustering (Van Gassen et al., 2015).',
  defaultParams: DEFAULT_FLOWSOM_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.gridX) || params.gridX < 2 || params.gridX > 25) {
      return 'SOM gridX must be between 2 and 25.';
    }
    if (!Number.isFinite(params.gridY) || params.gridY < 2 || params.gridY > 25) {
      return 'SOM gridY must be between 2 and 25.';
    }
    const nNodes = Math.round(params.gridX) * Math.round(params.gridY);
    if (!Number.isFinite(params.nMetaclusters) || params.nMetaclusters < 2 || params.nMetaclusters >= nNodes) {
      return `nMetaclusters must be between 2 and ${nNodes - 1}.`;
    }
    if (!Number.isFinite(params.rlen) || params.rlen < 1 || params.rlen > 100) {
      return 'Training passes (rlen) must be between 1 and 100.';
    }
    if (!Number.isFinite(params.consensusRuns) || params.consensusRuns < 1 || params.consensusRuns > 100) {
      return 'Consensus runs must be between 1 and 100.';
    }
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 2) {
      return 'FlowSOM requires at least 2 feature channels.';
    }
    if (ctx?.nEvents !== undefined && ctx.nEvents < nNodes) {
      return `FlowSOM (${params.gridX}×${params.gridY} = ${nNodes} nodes) requires at least ${nNodes} events.`;
    }
    return null;
  },

  run(input: HighDimInput, rawParams: FlowSomParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    checkHighDimAbort(signal);
    const t0 = performance.now();
    const params: FlowSomParams = { ...DEFAULT_FLOWSOM_PARAMS, ...rawParams };
    const err = flowsomAlgorithm.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
    if (err) throw new Error(err);

    const warnings: string[] = [];
    const n = input.nEvents;
    const p = input.channels.length;
    const gridX = Math.round(params.gridX);
    const gridY = Math.round(params.gridY);
    const nNodes = gridX * gridY;
    const nMeta = Math.round(params.nMetaclusters);
    const rlen = Math.round(params.rlen);
    const consensusRuns = Math.round(params.consensusRuns);
    const seed = Math.trunc(params.seed);

    progress({ pct: 3, stage: 'Preparing feature matrix' });
    const prepared = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
    const X = prepared.data;
    checkHighDimAbort(signal);

    // Precompute squared grid distances between all SOM nodes
    const gridDistSq = new Float64Array(nNodes * nNodes);
    for (let a = 0; a < nNodes; a++) {
      const ax = a % gridX;
      const ay = Math.floor(a / gridX);
      for (let b = 0; b < nNodes; b++) {
        const bx = b % gridX;
        const by = Math.floor(b / gridX);
        const dx = ax - bx;
        const dy = ay - by;
        gridDistSq[a * nNodes + b] = dx * dx + dy * dy;
      }
    }

    // 1. Initialize SOM codebook from M distinct seeded data events
    const initIds = seededSampleIndices(n, nNodes, seed, false);
    const W = new Float64Array(nNodes * p);
    for (let m = 0; m < nNodes; m++) {
      const srcOff = initIds[m] * p;
      const dstOff = m * p;
      for (let j = 0; j < p; j++) W[dstOff + j] = X[srcOff + j];
    }

    // Training subset cap for 1M+ event files (SOM trains on up to 100k seeded events, then maps ALL n events to exact BMU)
    const maxTrain = 100_000;
    const trainIndices = n > maxTrain ? seededSampleIndices(n, maxTrain, seed ^ 0x45d9f3b, false) : null;
    const nTrain = trainIndices ? trainIndices.length : n;
    if (trainIndices) {
      warnings.push(
        `SOM codebook trained on ${nTrain.toLocaleString()} seeded events; all ${n.toLocaleString()} events mapped to exact BMU.`,
      );
    }

    // 2. Online SOM training (linearly decaying learning rate and Gaussian neighbourhood radius)
    const rng = createRng(seed ^ 0x13579bdf);
    const rStart = Math.max(1.5, (2 / 3) * Math.hypot(gridX - 1, gridY - 1));
    const rEnd = 0.5;
    const alphaStart = params.alphaStart;
    const alphaEnd = params.alphaEnd;
    const totalSteps = rlen * nTrain;
    let step = 0;

    for (let pass = 0; pass < rlen; pass++) {
      checkHighDimAbort(signal);
      progress({
        pct: 6 + Math.round((pass / rlen) * 58),
        stage: `Training ${gridX}×${gridY} SOM (pass ${pass + 1}/${rlen})`,
        iteration: pass + 1,
        totalIterations: rlen,
      });

      for (let t = 0; t < nTrain; t++) {
        if ((t & 2047) === 0) checkHighDimAbort(signal);
        const pick = rng.nextInt(nTrain);
        const evIdx = trainIndices ? trainIndices[pick] : pick;
        const xOff = evIdx * p;

        // Find Best Matching Unit (BMU)
        let bmu = 0;
        let bestD = Infinity;
        for (let m = 0; m < nNodes; m++) {
          const wOff = m * p;
          let ds = 0;
          for (let j = 0; j < p; j++) {
            const diff = X[xOff + j] - W[wOff + j];
            ds += diff * diff;
            if (ds >= bestD) break;
          }
          if (ds < bestD) {
            bestD = ds;
            bmu = m;
          }
        }

        const frac = step / Math.max(1, totalSteps - 1);
        const alpha = alphaStart + (alphaEnd - alphaStart) * frac;
        const radius = rStart + (rEnd - rStart) * frac;
        const twoRadSq = 2 * radius * radius;
        const cutSq = (2.5 * radius) * (2.5 * radius);
        const gOff = bmu * nNodes;

        for (let m = 0; m < nNodes; m++) {
          const gd2 = gridDistSq[gOff + m];
          if (gd2 > cutSq) continue;
          const h = gd2 === 0 ? 1.0 : Math.exp(-gd2 / twoRadSq);
          const rate = alpha * h;
          const wOff = m * p;
          for (let j = 0; j < p; j++) {
            W[wOff + j] += rate * (X[xOff + j] - W[wOff + j]);
          }
        }
        step++;
      }
    }

    // 3. Map ALL events to their exact BMU node (0..nNodes-1)
    progress({ pct: 68, stage: `Mapping ${n.toLocaleString()} events to SOM nodes` });
    const eventBmu = new Int32Array(n);
    const nodeCounts = new Int32Array(nNodes);
    const nodeMembers: number[][] = Array.from({ length: nNodes }, () => []);

    for (let i = 0; i < n; i++) {
      if ((i & 4095) === 0) checkHighDimAbort(signal);
      const xOff = i * p;
      let bmu = 0;
      let bestD = Infinity;
      for (let m = 0; m < nNodes; m++) {
        const wOff = m * p;
        let ds = 0;
        for (let j = 0; j < p; j++) {
          const diff = X[xOff + j] - W[wOff + j];
          ds += diff * diff;
          if (ds >= bestD) break;
        }
        if (ds < bestD) {
          bestD = ds;
          bmu = m;
        }
      }
      eventBmu[i] = bmu;
      nodeCounts[bmu]++;
      nodeMembers[bmu].push(i);
    }

    // 4. Pairwise Euclidean distance matrix between SOM codebook vectors + Prim MST + Layout
    progress({ pct: 76, stage: 'Building Prim Minimum Spanning Tree' });
    const nodeDist = new Float64Array(nNodes * nNodes);
    for (let a = 0; a < nNodes; a++) {
      const aOff = a * p;
      for (let b = a + 1; b < nNodes; b++) {
        const bOff = b * p;
        let ds = 0;
        for (let j = 0; j < p; j++) {
          const diff = W[aOff + j] - W[bOff + j];
          ds += diff * diff;
        }
        const d = Math.sqrt(ds);
        nodeDist[a * nNodes + b] = d;
        nodeDist[b * nNodes + a] = d;
      }
    }
    const mstEdges = buildPrimMst(nodeDist, nNodes);
    const mstLayout = layoutMst2d(nNodes, gridX, gridY, mstEdges);

    // 5. Consensus metaclustering (Monti et al. 2003) on SOM codebook vectors
    progress({ pct: 82, stage: `Consensus metaclustering (${consensusRuns} runs → ${nMeta} metaclusters)` });
    const rawNodeMeta = consensusMetacluster(nodeDist, nNodes, nMeta, consensusRuns, seed ^ 0x7f4a7c15);

    // Deterministically re-order metaclusters 1..nMeta by descending event count
    const metaCounts = new Int32Array(nMeta);
    for (let m = 0; m < nNodes; m++) metaCounts[rawNodeMeta[m]] += nodeCounts[m];
    const metaOrder = Array.from({ length: nMeta }, (_, c) => c).sort((a, b) => {
      if (metaCounts[b] !== metaCounts[a]) return metaCounts[b] - metaCounts[a];
      return a - b;
    });
    const metaRemap = new Int32Array(nMeta);
    for (let newIdx = 0; newIdx < nMeta; newIdx++) metaRemap[metaOrder[newIdx]] = newIdx + 1;

    const nodeMetacluster = Array.from({ length: nNodes }, (_, m) => metaRemap[rawNodeMeta[m]]);

    const nodeCol = new Float32Array(n);
    const metaCol = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const b = eventBmu[i];
      nodeCol[i] = b + 1;
      metaCol[i] = nodeMetacluster[b];
    }

    // Per-node medians and codebook arrays
    progress({ pct: 90, stage: 'Computing node & metacluster statistics' });
    const codebook: number[][] = Array.from({ length: nNodes }, (_, m) =>
      Array.from({ length: p }, (__, j) => W[m * p + j]),
    );
    const nodeMedians: number[][] = Array.from({ length: nNodes }, (_, m) => {
      const mem = nodeMembers[m];
      if (mem.length === 0) return codebook[m].slice();
      const buf = new Float32Array(mem.length);
      const mid = mem.length >> 1;
      const meds = new Array<number>(p);
      for (let j = 0; j < p; j++) {
        for (let k = 0; k < mem.length; k++) buf[k] = X[mem[k] * p + j];
        buf.sort();
        meds[j] = mem.length % 2 === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
      }
      return meds;
    });

    const clusters = computeClusterTable(
      X,
      n,
      p,
      metaCol,
      nMeta,
      'Metacluster',
      input.sampleIds,
      input.sampleNames,
    );

    const prefix = params.prefix.trim() || 'FlowSOM';
    const nodeChannel = `${prefix}_node`;
    const metaclusterChannel = `${prefix}_metacluster`;

    const summary: FlowSomSummary = {
      kind: 'flowsom',
      gridX,
      gridY,
      nNodes,
      nMetaclusters: nMeta,
      rlen,
      consensusRuns,
      channels: [...input.channels],
      codebook,
      nodeMedians,
      nodeCounts: Array.from(nodeCounts),
      nodeMetacluster,
      mstEdges,
      mstLayout,
      clusters,
      ...(input.sampleNames ? { sampleNames: [...input.sampleNames] } : {}),
      nodeChannel,
      metaclusterChannel,
      nTrained: nTrain,
      inferredCount: 0,
    };

    progress({ pct: 100, stage: 'FlowSOM complete' });
    return {
      channels: [
        {
          name: metaclusterChannel,
          label: `${prefix} Metacluster (1–${nMeta})`,
          values: metaCol,
          range: nMeta + 1,
          categorical: true,
        },
        {
          name: nodeChannel,
          label: `${prefix} SOM Node (1–${nNodes})`,
          values: nodeCol,
          range: nNodes + 1,
          categorical: true,
        },
      ],
      summary,
      warnings,
      elapsedMs: performance.now() - t0,
    };
  },
};
