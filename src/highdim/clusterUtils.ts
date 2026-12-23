// SPDX-License-Identifier: AGPL-3.0-only
// Shared clustering utilities:
// - Per-cluster abundance & marker expression summary table (means, exact medians, per-sample breakdown)
// - Agglomerative average-linkage (UPGMA) hierarchical clustering on symmetric distance matrices
// - Majority-vote kNN label inference for unclustered events
// - Hubert & Arabie Adjusted Rand Index (ARI) for cluster validation.
import { createRng } from './rng';
import { checkHighDimAbort, type ClusterTableRow, type DistanceMetric, type ProgressCallback } from './types';

/**
 * Compute per-cluster summary rows (count, %, feature means & exact medians, and optional per-sample breakdown)
 * for 1-based cluster assignments `labels` in {1..nClusters}.
 */
export function computeClusterTable(
  X: Float32Array,
  n: number,
  p: number,
  labels: Int32Array | Float32Array,
  nClusters: number,
  prefix = 'Cluster',
  sampleIds?: Int32Array,
  sampleNames?: string[],
): ClusterTableRow[] {
  const counts = new Int32Array(nClusters);
  const sums = Array.from({ length: nClusters }, () => new Float64Array(p));
  const members: number[][] = Array.from({ length: nClusters }, () => []);

  let nSamples = 0;
  let sampleTotals: Int32Array | null = null;
  let perSample: Int32Array[] | null = null;
  if (sampleIds && sampleIds.length === n) {
    let maxSid = -1;
    for (let i = 0; i < n; i++) if (sampleIds[i] > maxSid) maxSid = sampleIds[i];
    nSamples = Math.max(sampleNames?.length ?? 0, maxSid + 1);
    if (nSamples > 0) {
      sampleTotals = new Int32Array(nSamples);
      perSample = Array.from({ length: nClusters }, () => new Int32Array(nSamples));
    }
  }

  for (let i = 0; i < n; i++) {
    const c = Math.round(labels[i]) - 1;
    if (c < 0 || c >= nClusters) continue;
    counts[c]++;
    members[c].push(i);
    const off = i * p;
    const s = sums[c];
    for (let j = 0; j < p; j++) s[j] += X[off + j];
    if (sampleIds && sampleTotals && perSample) {
      const sid = sampleIds[i];
      if (sid >= 0 && sid < nSamples) {
        sampleTotals[sid]++;
        perSample[c][sid]++;
      }
    }
  }

  const rows: ClusterTableRow[] = [];
  for (let c = 0; c < nClusters; c++) {
    const cnt = counts[c];
    const means = new Array<number>(p);
    const medians = new Array<number>(p);
    if (cnt === 0) {
      means.fill(0);
      medians.fill(0);
    } else {
      const mem = members[c];
      const buf = new Float32Array(cnt);
      const mid = cnt >> 1;
      for (let j = 0; j < p; j++) {
        means[j] = sums[c][j] / cnt;
        for (let m = 0; m < cnt; m++) buf[m] = X[mem[m] * p + j];
        buf.sort();
        medians[j] = cnt % 2 === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
      }
    }

    const row: ClusterTableRow = {
      id: c + 1,
      label: `${prefix} ${c + 1}`,
      count: cnt,
      pct: n > 0 ? (cnt / n) * 100 : 0,
      medians,
      means,
    };
    if (perSample && sampleTotals && nSamples > 0) {
      const sc: number[] = [];
      const sp: number[] = [];
      for (let s = 0; s < nSamples; s++) {
        sc.push(perSample[c][s]);
        sp.push(sampleTotals[s] > 0 ? (perSample[c][s] / sampleTotals[s]) * 100 : 0);
      }
      row.perSampleCounts = sc;
      row.perSamplePcts = sp;
    }
    rows.push(row);
  }
  return rows;
}

export interface HierarchicalMerge {
  left: number;
  right: number;
  distance: number;
  size: number;
}

export interface AgglomerativeResult {
  /** 0-based cluster assignment (length n, values in 0..k-1). */
  assignments: Int32Array;
  /** Complete merge tree (length n - 1) for dendrogram rendering. */
  merges: HierarchicalMerge[];
  /** Leaf permutation order for dendrogram display. */
  leafOrder: number[];
}

/**
 * Agglomerative average-linkage (UPGMA) hierarchical clustering on an n × n symmetric distance matrix `dist`
 * (row-major Float64Array). Cuts the tree into `k` clusters.
 */
export function agglomerativeAverageLinkage(
  distInput: Float64Array,
  n: number,
  kIn: number,
): AgglomerativeResult {
  const k = Math.max(1, Math.min(n, Math.round(kIn)));
  if (n <= 1) {
    return {
      assignments: new Int32Array(n),
      merges: [],
      leafOrder: n === 1 ? [0] : [],
    };
  }

  // Copy working distance matrix between active clusters (indexed by cluster slot 0..n-1)
  const D = new Float64Array(distInput);
  const active = new Uint8Array(n);
  active.fill(1);
  const sizes = new Int32Array(n);
  sizes.fill(1);
  // Node IDs in the merge tree (0..n-1 are leaves, n..2n-2 are internal merges)
  const treeId = new Int32Array(n);
  const leafLists: number[][] = Array.from({ length: n }, (_, i) => [i]);
  for (let i = 0; i < n; i++) treeId[i] = i;

  const merges: HierarchicalMerge[] = [];
  let cutAssignments: Int32Array | null = null;
  let activeCount = n;

  const snapshotCut = () => {
    const out = new Int32Array(n);
    let cid = 0;
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue;
      for (const leaf of leafLists[i]) out[leaf] = cid;
      cid++;
    }
    return out;
  };

  if (activeCount === k) cutAssignments = snapshotCut();

  for (let step = 0; step < n - 1; step++) {
    let bestA = -1;
    let bestB = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue;
      const rowOff = i * n;
      for (let j = i + 1; j < n; j++) {
        if (!active[j]) continue;
        const d = D[rowOff + j];
        if (d < bestD) {
          bestD = d;
          bestA = i;
          bestB = j;
        }
      }
    }
    if (bestA < 0 || bestB < 0) break;

    const sizeA = sizes[bestA];
    const sizeB = sizes[bestB];
    const newSize = sizeA + sizeB;
    merges.push({
      left: treeId[bestA],
      right: treeId[bestB],
      distance: Number.isFinite(bestD) ? bestD : 0,
      size: newSize,
    });

    // UPGMA distance update: d(A U B, C) = (|A| d(A, C) + |B| d(B, C)) / (|A| + |B|)
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === bestA || c === bestB) continue;
      const dNew = (sizeA * D[bestA * n + c] + sizeB * D[bestB * n + c]) / newSize;
      D[bestA * n + c] = dNew;
      D[c * n + bestA] = dNew;
    }

    sizes[bestA] = newSize;
    treeId[bestA] = n + step;
    leafLists[bestA] = leafLists[bestA].concat(leafLists[bestB]);
    leafLists[bestB] = [];
    active[bestB] = 0;
    activeCount--;

    if (activeCount === k && !cutAssignments) {
      cutAssignments = snapshotCut();
    }
  }

  // Final surviving slot contains the complete dendrogram leaf order
  let rootSlot = 0;
  for (let i = 0; i < n; i++) {
    if (active[i]) {
      rootSlot = i;
      break;
    }
  }
  const leafOrder = leafLists[rootSlot].length === n ? leafLists[rootSlot] : Array.from({ length: n }, (_, i) => i);

  return {
    assignments: cutAssignments ?? new Int32Array(n),
    merges,
    leafOrder,
  };
}

/**
 * Extend 1-based cluster labels computed on a reference subset (`refIndices`) to all `nTotal` events
 * by majority vote among the `k` nearest reference events (ties broken by closest neighbour).
 */
export function inferLabelsByKnnVote(
  XAll: Float32Array,
  nTotal: number,
  p: number,
  refIndices: Int32Array,
  refLabels: Int32Array,
  opts: {
    k?: number;
    metric?: DistanceMetric;
    seed?: number;
    progress?: ProgressCallback;
    signal?: AbortSignal;
  } = {},
): { fullLabels: Int32Array; inferredFlag: Float32Array; nInferred: number } {
  const k = Math.max(1, Math.min(opts.k ?? 5, refIndices.length));
  const metric = opts.metric ?? 'euclidean';
  const nRef = refIndices.length;

  const fullLabels = new Int32Array(nTotal);
  const inferredFlag = new Float32Array(nTotal);
  const isRef = new Uint8Array(nTotal);

  for (let r = 0; r < nRef; r++) {
    const idx = refIndices[r];
    isRef[idx] = 1;
    fullLabels[idx] = refLabels[r];
    inferredFlag[idx] = 0;
  }

  const queries: number[] = [];
  for (let i = 0; i < nTotal; i++) {
    if (!isRef[i]) queries.push(i);
  }
  if (queries.length === 0) return { fullLabels, inferredFlag, nInferred: 0 };

  const XRef = new Float32Array(nRef * p);
  for (let r = 0; r < nRef; r++) {
    const srcOff = refIndices[r] * p;
    XRef.set(XAll.subarray(srcOff, srcOff + p), r * p);
  }

  // Deterministic RP-buckets when nRef > 8000 for fast browser inference
  const useRp = nRef > 8000;
  const rng = createRng((opts.seed ?? 42) + 73319);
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
    const a = ids[rng.nextInt(ids.length)];
    let b = ids[rng.nextInt(ids.length)];
    if (b === a) b = ids[(rng.nextInt(ids.length - 1) + 1) % ids.length];
    const proj = new Float32Array(p);
    let norm = 0;
    for (let j = 0; j < p; j++) {
      const diff = XRef[a * p + j] - XRef[b * p + j];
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

  if (useRp) {
    const allRef = new Int32Array(nRef);
    for (let r = 0; r < nRef; r++) allRef[r] = r;
    for (let t = 0; t < 6; t++) {
      checkHighDimAbort(opts.signal);
      trees.push(buildTree(allRef, 0));
    }
  }

  const bestIdx = new Int32Array(k);
  const bestDist = new Float32Array(k);
  const seenStamp = useRp ? new Int32Array(nRef) : null;
  let stamp = 0;

  const evalCandidate = (qOff: number, r: number) => {
    const rOff = r * p;
    let d = 0;
    if (metric === 'euclidean') {
      for (let j = 0; j < p; j++) {
        const diff = XAll[qOff + j] - XRef[rOff + j];
        d += diff * diff;
      }
    } else if (metric === 'manhattan') {
      for (let j = 0; j < p; j++) d += Math.abs(XAll[qOff + j] - XRef[rOff + j]);
    } else {
      let dot = 0,
        na = 0,
        nb = 0;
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

  const voteMap = new Map<number, number>();
  const nQ = queries.length;
  for (let qi = 0; qi < nQ; qi++) {
    if ((qi & 1023) === 0) {
      checkHighDimAbort(opts.signal);
      opts.progress?.({
        pct: 90 + Math.round((qi / nQ) * 9),
        stage: `Inferring cluster labels (${qi.toLocaleString()}/${nQ.toLocaleString()})`,
      });
    }
    const q = queries[qi];
    const qOff = q * p;
    bestDist.fill(Infinity);
    bestIdx.fill(-1);

    if (useRp && seenStamp) {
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

    voteMap.clear();
    let bestLbl = bestIdx[0] >= 0 ? refLabels[bestIdx[0]] : 1;
    let bestVotes = -1;
    for (let j = 0; j < k; j++) {
      const r = bestIdx[j];
      if (r < 0) continue;
      const lbl = refLabels[r];
      const next = (voteMap.get(lbl) ?? 0) + 1;
      voteMap.set(lbl, next);
      if (next > bestVotes) {
        bestVotes = next;
        bestLbl = lbl;
      }
    }
    fullLabels[q] = bestLbl;
    inferredFlag[q] = 1;
  }

  return { fullLabels, inferredFlag, nInferred: nQ };
}

/**
 * Hubert & Arabie (1985) Adjusted Rand Index (ARI) between two integer labelings of length n.
 * Returns 1.0 for identical partitions (up to label permutation), ~0 for random partitions.
 */
export function adjustedRandIndex(a: Int32Array | Float32Array | number[], b: Int32Array | Float32Array | number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 1;

  const mapA = new Map<number, number>();
  const mapB = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const va = Math.round(a[i]);
    const vb = Math.round(b[i]);
    if (!mapA.has(va)) mapA.set(va, mapA.size);
    if (!mapB.has(vb)) mapB.set(vb, mapB.size);
  }
  const nA = mapA.size;
  const nB = mapB.size;
  const table = new Int32Array(nA * nB);
  const rowSum = new Int32Array(nA);
  const colSum = new Int32Array(nB);

  for (let i = 0; i < n; i++) {
    const r = mapA.get(Math.round(a[i]))!;
    const c = mapB.get(Math.round(b[i]))!;
    table[r * nB + c]++;
    rowSum[r]++;
    colSum[c]++;
  }

  const comb2 = (x: number) => (x * (x - 1)) / 2;
  let sumComb = 0;
  for (let i = 0; i < table.length; i++) sumComb += comb2(table[i]);
  let sumA = 0;
  for (let r = 0; r < nA; r++) sumA += comb2(rowSum[r]);
  let sumB = 0;
  for (let c = 0; c < nB; c++) sumB += comb2(colSum[c]);

  const totalComb = comb2(n);
  if (totalComb <= 0) return 1;
  const expected = (sumA * sumB) / totalComb;
  const maxIndex = 0.5 * (sumA + sumB);
  const denom = maxIndex - expected;
  if (Math.abs(denom) < 1e-12) return sumComb === maxIndex ? 1 : 0;
  return (sumComb - expected) / denom;
}
