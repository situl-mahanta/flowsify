// SPDX-License-Identifier: AGPL-3.0-only
// Pure, side-effect-free statistical comparison & visualization data builders for High-Dimensional Cytometry:
// - Mann-Whitney U test (exact DP for small untied samples, tie-corrected normal approximation with continuity correction)
// - Benjamini-Hochberg FDR q-value adjustment
// - Cluster abundance comparison across two sample groups (e.g., Control vs Stimulated)
// - Cluster × marker expression heatmap matrix with column normalization and dual UPGMA dendrogram ordering.

import { agglomerativeAverageLinkage, type HierarchicalMerge } from './clusterUtils';
import type { ClusterTableRow } from './types';

/** High-accuracy complementary error function erfc(x) (Abramowitz & Stegun 7.1.26, max error < 1.5e-7). */
export function erfc(x: number): number {
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.5 * ax);
  const poly =
    t *
    Math.exp(
      -ax * ax -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? poly : 2 - poly;
}

/** Exact two-sided Mann-Whitney U p-value via dynamic programming for untied small samples (n1 * n2 <= 400). */
function exactMannWhitneyTwoSidedP(n1: number, n2: number, uStat: number): number {
  const maxU = n1 * n2;
  const uMin = Math.min(Math.round(uStat), maxU - Math.round(uStat));
  // Exact counts of subsets of size n1 from {1..n1+n2} with U-statistic == u
  const N = n1 + n2;
  const ways = Array.from({ length: n1 + 1 }, () => new Float64Array(maxU + 1));
  ways[0][0] = 1;
  for (let rank = 1; rank <= N; rank++) {
    const kMax = Math.min(n1, rank);
    for (let k = kMax; k >= 1; k--) {
      // Adding `rank` as the k-th chosen element increases U by (rank - k)
      const delta = rank - k;
      const cur = ways[k];
      const prev = ways[k - 1];
      for (let u = maxU; u >= delta; u--) {
        cur[u] += prev[u - delta];
      }
    }
  }
  let total = 0;
  let tail = 0;
  const row = ways[n1];
  for (let u = 0; u <= maxU; u++) {
    total += row[u];
    if (u <= uMin) tail += row[u];
  }
  if (total <= 0) return 1;
  return Math.min(1, (2 * tail) / total);
}

export interface MannWhitneyResult {
  u: number;
  z: number;
  pValue: number;
  exact: boolean;
  nA: number;
  nB: number;
  meanA: number;
  meanB: number;
  medianA: number;
  medianB: number;
  /** Rank-biserial correlation r = 1 - 2U / (nA * nB) in [-1, 1] (positive when B > A or sign aligned to B - A). */
  rankBiserialR: number;
}

function medianOf(vals: number[]): number {
  if (vals.length === 0) return NaN;
  const s = [...vals].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function meanOf(vals: number[]): number {
  if (vals.length === 0) return NaN;
  let sum = 0;
  for (let i = 0; i < vals.length; i++) sum += vals[i];
  return sum / vals.length;
}

/**
 * Two-sided Mann-Whitney U (Wilcoxon rank-sum) test comparing independent samples `groupA` and `groupB`.
 * Uses exact distribution DP when untied and `nA * nB <= 400`, otherwise tie-corrected normal approximation
 * with continuity correction.
 */
export function mannWhitneyU(groupAIn: number[], groupBIn: number[]): MannWhitneyResult {
  const groupA = groupAIn.filter((v) => Number.isFinite(v));
  const groupB = groupBIn.filter((v) => Number.isFinite(v));
  const nA = groupA.length;
  const nB = groupB.length;
  const meanA = meanOf(groupA);
  const meanB = meanOf(groupB);
  const medianA = medianOf(groupA);
  const medianB = medianOf(groupB);

  if (nA === 0 || nB === 0) {
    return { u: NaN, z: 0, pValue: 1, exact: false, nA, nB, meanA, meanB, medianA, medianB, rankBiserialR: 0 };
  }

  const N = nA + nB;
  const combined: { val: number; grp: 0 | 1 }[] = [];
  for (let i = 0; i < nA; i++) combined.push({ val: groupA[i], grp: 0 });
  for (let i = 0; i < nB; i++) combined.push({ val: groupB[i], grp: 1 });
  combined.sort((a, b) => a.val - b.val);

  let rankSumA = 0;
  let tieCorrection = 0;
  let hasTies = false;

  let i = 0;
  while (i < N) {
    let j = i + 1;
    while (j < N && combined[j].val === combined[i].val) j++;
    const count = j - i;
    if (count > 1) {
      hasTies = true;
      tieCorrection += count * count * count - count;
    }
    // Average 1-based rank for indices i..j-1 is (i + 1 + j) / 2
    const avgRank = 0.5 * (i + 1 + j);
    for (let k = i; k < j; k++) {
      if (combined[k].grp === 0) rankSumA += avgRank;
    }
    i = j;
  }

  const uA = rankSumA - (nA * (nA + 1)) / 2;
  const uB = nA * nB - uA;
  const uMin = Math.min(uA, uB);
  const mu = 0.5 * nA * nB;
  const rankBiserialR = nA * nB > 0 ? (uB - uA) / (nA * nB) : 0; // positive when B tends larger than A

  const denomVar = N > 1 ? N + 1 - tieCorrection / (N * (N - 1)) : 0;
  const sigma = Math.sqrt(Math.max(0, ((nA * nB) / 12) * denomVar));

  if (sigma <= 1e-12) {
    return { u: uMin, z: 0, pValue: 1, exact: !hasTies, nA, nB, meanA, meanB, medianA, medianB, rankBiserialR };
  }

  // Continuity-corrected z-score (signed: positive if B > A)
  const diff = uB - mu;
  const z = (Math.sign(diff) * Math.max(0, Math.abs(diff) - 0.5)) / sigma;

  if (!hasTies && nA * nB <= 400) {
    const pExact = exactMannWhitneyTwoSidedP(nA, nB, uMin);
    return { u: uMin, z, pValue: pExact, exact: true, nA, nB, meanA, meanB, medianA, medianB, rankBiserialR };
  }

  const pApprox = Math.min(1, Math.max(0, erfc(Math.abs(z) / Math.SQRT2)));
  return { u: uMin, z, pValue: pApprox, exact: false, nA, nB, meanA, meanB, medianA, medianB, rankBiserialR };
}

/**
 * Benjamini-Hochberg (1995) False Discovery Rate (FDR) q-value adjustment.
 * Preserves input array length and index order; non-finite p-values map to NaN.
 */
export function benjaminiHochberg(pValues: number[]): number[] {
  const n = pValues.length;
  const out = new Array<number>(n).fill(NaN);
  const valid: { idx: number; p: number }[] = [];
  for (let i = 0; i < n; i++) {
    const p = pValues[i];
    if (Number.isFinite(p)) valid.push({ idx: i, p: Math.min(1, Math.max(0, p)) });
  }
  const m = valid.length;
  if (m === 0) return out;

  valid.sort((a, b) => a.p - b.p);
  let minSoFar = 1;
  for (let r = m - 1; r >= 0; r--) {
    const rank = r + 1;
    const rawQ = (valid[r].p * m) / rank;
    if (rawQ < minSoFar) minSoFar = rawQ;
    out[valid[r].idx] = Math.min(1, Math.max(0, minSoFar));
  }
  return out;
}

export interface ClusterAbundanceComparisonRow {
  clusterId: number;
  label: string;
  nA: number;
  nB: number;
  meanA: number;
  meanB: number;
  medianA: number;
  medianB: number;
  /** meanB - meanA (percentage points). */
  diffPct: number;
  /** log2((meanB + eps) / (meanA + eps)) with pseudocount eps = 0.05%. */
  log2Fc: number;
  uStat: number;
  zStat: number;
  pValue: number;
  qValue: number;
  exact: boolean;
  significant: boolean;
}

/**
 * Compare per-sample cluster abundance percentages between Group A and Group B
 * using two-sided Mann-Whitney U tests + Benjamini-Hochberg FDR adjustment.
 */
export function compareClusterAbundance(
  clusters: { id: number; label: string; perSamplePcts: number[] }[],
  groupAIndices: number[],
  groupBIndices: number[],
  fdrThreshold = 0.05,
): ClusterAbundanceComparisonRow[] {
  const eps = 0.05; // 0.05% pseudocount prevents log2(0) blowup on absent clusters
  const raw = clusters.map((c) => {
    const valsA = groupAIndices.map((idx) => c.perSamplePcts[idx]).filter((v) => Number.isFinite(v));
    const valsB = groupBIndices.map((idx) => c.perSamplePcts[idx]).filter((v) => Number.isFinite(v));
    const mw = mannWhitneyU(valsA, valsB);
    const meanA = Number.isFinite(mw.meanA) ? mw.meanA : 0;
    const meanB = Number.isFinite(mw.meanB) ? mw.meanB : 0;
    const log2Fc = Math.log2((meanB + eps) / (meanA + eps));
    return {
      clusterId: c.id,
      label: c.label,
      nA: mw.nA,
      nB: mw.nB,
      meanA,
      meanB,
      medianA: Number.isFinite(mw.medianA) ? mw.medianA : 0,
      medianB: Number.isFinite(mw.medianB) ? mw.medianB : 0,
      diffPct: meanB - meanA,
      log2Fc,
      uStat: mw.u,
      zStat: mw.z,
      pValue: mw.pValue,
      exact: mw.exact,
    };
  });

  const qVals = benjaminiHochberg(raw.map((r) => r.pValue));
  return raw.map((r, i) => {
    const qValue = Number.isFinite(qVals[i]) ? qVals[i] : 1;
    return {
      ...r,
      qValue,
      significant: qValue < fdrThreshold,
    };
  });
}

export type HeatmapNormMode = 'zscore' | 'minmax' | 'raw';
export type HeatmapStatMode = 'median' | 'mean';

export interface HeatmapData {
  /** Ordered row indices into the original `rows` array. */
  rowOrder: number[];
  /** Ordered column indices into the original `channels` array. */
  colOrder: number[];
  /** Raw expression matrix in original row/col indexing: raw[rowIdx][colIdx]. */
  raw: number[][];
  /** Normalized display matrix in original row/col indexing (values in [0, 1] for colormap LUT). */
  norm01: number[][];
  /** Normalized numeric value (z-score or [0,1] or raw) for tooltip display. */
  normVal: number[][];
  rowMerges: HierarchicalMerge[];
  colMerges: HierarchicalMerge[];
  valueMin: number;
  valueMax: number;
  normMode: HeatmapNormMode;
  statMode: HeatmapStatMode;
}

/**
 * Prepare a cluster × marker expression heatmap with normalization and optional dual UPGMA
 * hierarchical clustering (rows = clusters, cols = markers).
 */
export function buildClusterHeatmapData(
  rows: ClusterTableRow[],
  channels: string[],
  opts: {
    statMode?: HeatmapStatMode;
    normMode?: HeatmapNormMode;
    clusterRows?: boolean;
    clusterCols?: boolean;
    zClamp?: number;
  } = {},
): HeatmapData {
  const statMode = opts.statMode ?? 'median';
  const normMode = opts.normMode ?? 'zscore';
  const clusterRows = opts.clusterRows ?? true;
  const clusterCols = opts.clusterCols ?? true;
  const zClamp = opts.zClamp ?? 2.5;

  const nR = rows.length;
  const nC = channels.length;
  const raw: number[][] = Array.from({ length: nR }, (_, r) => {
    const src = statMode === 'mean' ? rows[r].means : rows[r].medians;
    return Array.from({ length: nC }, (__, c) => (Number.isFinite(src[c]) ? src[c] : 0));
  });

  const normVal: number[][] = Array.from({ length: nR }, () => new Array<number>(nC).fill(0));
  const norm01: number[][] = Array.from({ length: nR }, () => new Array<number>(nC).fill(0.5));

  let valueMin = Infinity;
  let valueMax = -Infinity;

  if (normMode === 'zscore') {
    valueMin = -zClamp;
    valueMax = zClamp;
    for (let c = 0; c < nC; c++) {
      let sum = 0;
      for (let r = 0; r < nR; r++) sum += raw[r][c];
      const mu = nR > 0 ? sum / nR : 0;
      let vSum = 0;
      for (let r = 0; r < nR; r++) {
        const d = raw[r][c] - mu;
        vSum += d * d;
      }
      const sd = nR > 1 ? Math.sqrt(vSum / nR) : 0;
      for (let r = 0; r < nR; r++) {
        const z = sd > 1e-9 ? (raw[r][c] - mu) / sd : 0;
        normVal[r][c] = z;
        const clamped = Math.max(-zClamp, Math.min(zClamp, z));
        norm01[r][c] = (clamped + zClamp) / (2 * zClamp);
      }
    }
  } else if (normMode === 'minmax') {
    valueMin = 0;
    valueMax = 1;
    for (let c = 0; c < nC; c++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let r = 0; r < nR; r++) {
        if (raw[r][c] < lo) lo = raw[r][c];
        if (raw[r][c] > hi) hi = raw[r][c];
      }
      const span = hi - lo;
      for (let r = 0; r < nR; r++) {
        const v = span > 1e-9 ? (raw[r][c] - lo) / span : 0.5;
        normVal[r][c] = v;
        norm01[r][c] = Math.max(0, Math.min(1, v));
      }
    }
  } else {
    for (let r = 0; r < nR; r++) {
      for (let c = 0; c < nC; c++) {
        if (raw[r][c] < valueMin) valueMin = raw[r][c];
        if (raw[r][c] > valueMax) valueMax = raw[r][c];
      }
    }
    if (!Number.isFinite(valueMin) || !Number.isFinite(valueMax)) {
      valueMin = 0;
      valueMax = 1;
    }
    const span = valueMax - valueMin;
    for (let r = 0; r < nR; r++) {
      for (let c = 0; c < nC; c++) {
        normVal[r][c] = raw[r][c];
        norm01[r][c] = span > 1e-9 ? (raw[r][c] - valueMin) / span : 0.5;
      }
    }
  }

  // Row (cluster) UPGMA hierarchical clustering on normalized profile vectors
  let rowOrder = Array.from({ length: nR }, (_, i) => i);
  let rowMerges: HierarchicalMerge[] = [];
  if (clusterRows && nR >= 2 && nC >= 1) {
    const rowDist = new Float64Array(nR * nR);
    for (let a = 0; a < nR; a++) {
      for (let b = a + 1; b < nR; b++) {
        let ds = 0;
        for (let c = 0; c < nC; c++) {
          const diff = normVal[a][c] - normVal[b][c];
          ds += diff * diff;
        }
        const d = Math.sqrt(ds);
        rowDist[a * nR + b] = d;
        rowDist[b * nR + a] = d;
      }
    }
    const hc = agglomerativeAverageLinkage(rowDist, nR, 1);
    rowOrder = hc.leafOrder;
    rowMerges = hc.merges;
  }

  // Column (marker) UPGMA hierarchical clustering across cluster profiles
  let colOrder = Array.from({ length: nC }, (_, i) => i);
  let colMerges: HierarchicalMerge[] = [];
  if (clusterCols && nC >= 2 && nR >= 1) {
    const colDist = new Float64Array(nC * nC);
    for (let a = 0; a < nC; a++) {
      for (let b = a + 1; b < nC; b++) {
        let ds = 0;
        for (let r = 0; r < nR; r++) {
          const diff = normVal[r][a] - normVal[r][b];
          ds += diff * diff;
        }
        const d = Math.sqrt(ds);
        colDist[a * nC + b] = d;
        colDist[b * nC + a] = d;
      }
    }
    const hc = agglomerativeAverageLinkage(colDist, nC, 1);
    colOrder = hc.leafOrder;
    colMerges = hc.merges;
  }

  return {
    rowOrder,
    colOrder,
    raw,
    norm01,
    normVal,
    rowMerges,
    colMerges,
    valueMin,
    valueMax,
    normMode,
    statMode,
  };
}

/** Format cluster abundance differential comparison results as RFC-4180 CSV. */
export function formatAbundanceComparisonCsv(
  rows: ClusterAbundanceComparisonRow[],
  groupAName: string,
  groupBName: string,
): string {
  const esc = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const header = [
    'ClusterID',
    'Label',
    `Mean_${groupAName}_Pct`,
    `Mean_${groupBName}_Pct`,
    `Median_${groupAName}_Pct`,
    `Median_${groupBName}_Pct`,
    'Diff_Pct',
    'Log2FC',
    'MannWhitney_U',
    'P_Value',
    'BH_FDR_Q',
    'Significant',
  ].map(esc);
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.clusterId,
        esc(r.label),
        r.meanA.toFixed(4),
        r.meanB.toFixed(4),
        r.medianA.toFixed(4),
        r.medianB.toFixed(4),
        r.diffPct.toFixed(4),
        r.log2Fc.toFixed(4),
        Number.isFinite(r.uStat) ? r.uStat.toFixed(2) : '',
        r.pValue.toExponential(4),
        r.qValue.toExponential(4),
        r.significant ? 'TRUE' : 'FALSE',
      ].join(','),
    );
  }
  return lines.join('\n');
}

/** Format cluster expression heatmap table as RFC-4180 CSV (respecting dendrogram row/col order). */
export function formatHeatmapCsv(
  rows: ClusterTableRow[],
  channels: string[],
  heatmap: HeatmapData,
): string {
  const esc = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const orderedCols = heatmap.colOrder.map((c) => channels[c]);
  const header = ['ClusterID', 'Label', 'Events', 'Pct', ...orderedCols].map(esc);
  const lines = [header.join(',')];
  for (const rIdx of heatmap.rowOrder) {
    const r = rows[rIdx];
    const vals = heatmap.colOrder.map((cIdx) => heatmap.raw[rIdx][cIdx].toFixed(4));
    lines.push([r.id, esc(r.label), r.count, r.pct.toFixed(4), ...vals].join(','));
  }
  return lines.join('\n');
}
