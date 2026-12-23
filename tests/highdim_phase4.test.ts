// SPDX-License-Identifier: AGPL-3.0-only
// Phase (4) High-Dimensional Toolkit unit tests:
// - erfc numerical accuracy
// - Mann-Whitney U (exact DP for small untied samples, tie-corrected normal approx for ties / large n, symmetry)
// - Benjamini-Hochberg FDR q-value step-up monotonicity, order preservation, NaN handling
// - Cluster abundance differential comparison (expanded/depleted/unchanged clusters + CSV export)
// - Cluster × marker heatmap normalization (zscore / minmax / raw), dual UPGMA dendrogram grouping & CSV export.

import { describe, expect, it } from 'vitest';
import {
  benjaminiHochberg,
  buildClusterHeatmapData,
  compareClusterAbundance,
  erfc,
  formatAbundanceComparisonCsv,
  formatHeatmapCsv,
  mannWhitneyU,
} from '../src/highdim/stats';
import type { ClusterTableRow } from '../src/highdim/types';

describe('Phase 4 High-Dim — Mann-Whitney U & Benjamini-Hochberg FDR', () => {
  it('erfc matches standard normal tail probabilities to < 1e-6', () => {
    expect(erfc(0)).toBeCloseTo(1.0, 6);
    expect(erfc(1 / Math.SQRT2)).toBeCloseTo(0.3173105, 6);
    expect(erfc(1.95996398 / Math.SQRT2)).toBeCloseTo(0.05, 5);
    expect(erfc(-1) + erfc(1)).toBeCloseTo(2.0, 6);
  });

  it('mannWhitneyU computes exact two-sided p-values for small untied samples', () => {
    // nA = 4, nB = 4, completely separated: U = 0, exact two-sided p = 2 / C(8, 4) = 2/70
    const r4 = mannWhitneyU([1, 2, 3, 4], [10, 11, 12, 13]);
    expect(r4.exact).toBe(true);
    expect(r4.u).toBe(0);
    expect(r4.pValue).toBeCloseTo(2 / 70, 10);
    expect(r4.rankBiserialR).toBeCloseTo(1.0, 10);

    // nA = 5, nB = 5, completely separated: U = 0, exact two-sided p = 2 / C(10, 5) = 2/252
    const r5 = mannWhitneyU([2, 3, 4, 5, 6], [20, 21, 22, 23, 24]);
    expect(r5.exact).toBe(true);
    expect(r5.u).toBe(0);
    expect(r5.pValue).toBeCloseTo(2 / 252, 10);

    // Swapping A and B preserves U and pValue, negates z and rankBiserialR
    const r5Rev = mannWhitneyU([20, 21, 22, 23, 24], [2, 3, 4, 5, 6]);
    expect(r5Rev.u).toBe(r5.u);
    expect(r5Rev.pValue).toBeCloseTo(r5.pValue, 10);
    expect(r5Rev.z).toBeCloseTo(-r5.z, 10);
    expect(r5Rev.rankBiserialR).toBeCloseTo(-r5.rankBiserialR, 10);
  });

  it('mannWhitneyU handles ties and large samples cleanly with tie-corrected normal approximation', () => {
    // Identical samples -> p = 1, r = 0
    const identical = mannWhitneyU([5, 5, 10, 10, 15], [5, 5, 10, 10, 15]);
    expect(identical.pValue).toBeCloseTo(1.0, 6);
    expect(identical.rankBiserialR).toBeCloseTo(0, 10);

    // Large shifted samples with ties (nA = 25, nB = 25 -> nA*nB = 625 > 400 -> normal approx)
    const a = Array.from({ length: 25 }, (_, i) => Math.floor(i / 2));
    const b = Array.from({ length: 25 }, (_, i) => Math.floor(i / 2) + 8);
    const shifted = mannWhitneyU(a, b);
    expect(shifted.exact).toBe(false);
    expect(shifted.pValue).toBeLessThan(1e-4);
    expect(shifted.z).toBeGreaterThan(3.5);
  });

  it('benjaminiHochberg matches exact textbook step-up FDR values and preserves order', () => {
    // Sorted p = [0.005, 0.01, 0.04, 0.20, 0.50] (m = 5):
    // raw = [0.025, 0.025, 0.06667, 0.25, 0.50]
    const pUnsorted = [0.2, 0.005, 0.5, 0.04, 0.01];
    const q = benjaminiHochberg(pUnsorted);
    expect(q[1]).toBeCloseTo(0.025, 8);
    expect(q[4]).toBeCloseTo(0.025, 8);
    expect(q[3]).toBeCloseTo((0.04 * 5) / 3, 8);
    expect(q[0]).toBeCloseTo(0.25, 8);
    expect(q[2]).toBeCloseTo(0.5, 8);

    // Step-up monotonicity test: p = [0.01, 0.011] -> raw [0.02, 0.011] -> adjusted [0.011, 0.011]
    const qMono = benjaminiHochberg([0.01, 0.011]);
    expect(qMono[0]).toBeCloseTo(0.011, 8);
    expect(qMono[1]).toBeCloseTo(0.011, 8);

    // NaN entries stay NaN without altering effective m
    const qNan = benjaminiHochberg([0.01, NaN, 0.04]);
    expect(qNan[0]).toBeCloseTo(0.02, 8);
    expect(Number.isNaN(qNan[1])).toBe(true);
    expect(qNan[2]).toBeCloseTo(0.04, 8);
  });
});

describe('Phase 4 High-Dim — Cluster Abundance Differential Comparison', () => {
  it('detects expanded & depleted clusters across Control vs Stimulated cohorts with BH FDR and exports CSV', () => {
    // 5 Control samples (indices 0..4) vs 5 Stimulated samples (indices 5..9)
    const clusters = [
      {
        id: 1,
        label: 'Activated T',
        perSamplePcts: [4.2, 5.1, 4.8, 5.5, 4.6, 32.1, 35.4, 34.0, 36.8, 33.5],
      },
      {
        id: 2,
        label: 'Naive T',
        perSamplePcts: [46.0, 44.5, 45.2, 43.8, 45.9, 16.2, 14.8, 15.5, 13.9, 15.1],
      },
      {
        id: 3,
        label: 'B Cells',
        perSamplePcts: [24.8, 25.4, 25.0, 25.7, 24.5, 25.2, 24.9, 25.5, 24.6, 25.4],
      },
      {
        id: 4,
        label: 'Monocytes',
        perSamplePcts: [25.0, 25.0, 25.0, 25.0, 25.0, 26.5, 24.9, 25.0, 24.7, 26.0],
      },
    ];

    const res = compareClusterAbundance(clusters, [0, 1, 2, 3, 4], [5, 6, 7, 8, 9], 0.05);
    expect(res.length).toBe(4);

    // Cluster 1 strongly expanded
    expect(res[0].significant).toBe(true);
    expect(res[0].qValue).toBeLessThan(0.05);
    expect(res[0].log2Fc).toBeGreaterThan(2.5);
    expect(res[0].diffPct).toBeGreaterThan(25);

    // Cluster 2 strongly depleted
    expect(res[1].significant).toBe(true);
    expect(res[1].qValue).toBeLessThan(0.05);
    expect(res[1].log2Fc).toBeLessThan(-1.3);
    expect(res[1].diffPct).toBeLessThan(-25);

    // Clusters 3 & 4 unchanged
    expect(res[2].significant).toBe(false);
    expect(res[2].qValue).toBeGreaterThan(0.2);
    expect(res[3].significant).toBe(false);
    expect(res[3].qValue).toBeGreaterThan(0.2);

    // CSV formatting check
    const csv = formatAbundanceComparisonCsv(res, 'Control', 'Stimulated');
    const lines = csv.split('\n');
    expect(lines.length).toBe(5);
    expect(lines[0]).toContain('Mean_Control_Pct');
    expect(lines[0]).toContain('BH_FDR_Q');
    expect(lines[1]).toContain('Activated T');
    expect(lines[1]).toContain('TRUE');
  });
});

describe('Phase 4 High-Dim — Cluster Expression Heatmap & Dual UPGMA Dendrograms', () => {
  const sampleRows: ClusterTableRow[] = [
    // Clusters 1 and 3 share profile A (high M1/M2, low M3/M4)
    // Clusters 2 and 4 share profile B (low M1/M2, high M3/M4)
    { id: 1, label: 'C1', count: 300, pct: 30, medians: [8.0, 8.2, 0.5, 0.4], means: [8.1, 8.1, 0.5, 0.4] },
    { id: 2, label: 'C2', count: 250, pct: 25, medians: [0.4, 0.5, 7.9, 8.1], means: [0.4, 0.5, 7.9, 8.1] },
    { id: 3, label: 'C3', count: 250, pct: 25, medians: [7.8, 8.1, 0.6, 0.5], means: [7.8, 8.1, 0.6, 0.5] },
    { id: 4, label: 'C4', count: 200, pct: 20, medians: [0.5, 0.4, 8.0, 7.8], means: [0.5, 0.4, 8.0, 7.8] },
  ];
  const channels = ['M1', 'M2', 'M3', 'M4'];

  it('normalizes columns by z-score and minmax and clusters similar rows & markers adjacently', () => {
    const hmZ = buildClusterHeatmapData(sampleRows, channels, {
      statMode: 'median',
      normMode: 'zscore',
      clusterRows: true,
      clusterCols: true,
      zClamp: 2.5,
    });

    expect(hmZ.rowMerges.length).toBe(3);
    expect(hmZ.colMerges.length).toBe(3);

    // Every column z-score mean should be ~0 and norm01 in [0, 1]
    for (let c = 0; c < 4; c++) {
      const meanZ = hmZ.normVal.reduce((s, r) => s + r[c], 0) / 4;
      expect(meanZ).toBeCloseTo(0, 6);
      for (let r = 0; r < 4; r++) {
        expect(hmZ.norm01[r][c]).toBeGreaterThanOrEqual(0);
        expect(hmZ.norm01[r][c]).toBeLessThanOrEqual(1);
      }
    }

    // Clusters {0, 2} (profile A) must be adjacent in rowOrder, as must {1, 3} (profile B)
    const pos0 = hmZ.rowOrder.indexOf(0);
    const pos2 = hmZ.rowOrder.indexOf(2);
    const pos1 = hmZ.rowOrder.indexOf(1);
    const pos3 = hmZ.rowOrder.indexOf(3);
    expect(Math.abs(pos0 - pos2)).toBe(1);
    expect(Math.abs(pos1 - pos3)).toBe(1);

    // Markers {0, 1} must be adjacent in colOrder, as must {2, 3}
    const cpos0 = hmZ.colOrder.indexOf(0);
    const cpos1 = hmZ.colOrder.indexOf(1);
    const cpos2 = hmZ.colOrder.indexOf(2);
    const cpos3 = hmZ.colOrder.indexOf(3);
    expect(Math.abs(cpos0 - cpos1)).toBe(1);
    expect(Math.abs(cpos2 - cpos3)).toBe(1);

    // Min-max normalization spans [0, 1] per column
    const hmMm = buildClusterHeatmapData(sampleRows, channels, {
      normMode: 'minmax',
      clusterRows: false,
      clusterCols: false,
    });
    for (let c = 0; c < 4; c++) {
      const vals = hmMm.normVal.map((r) => r[c]);
      expect(Math.min(...vals)).toBeCloseTo(0, 8);
      expect(Math.max(...vals)).toBeCloseTo(1, 8);
    }

    // CSV respects dendrogram ordering
    const csv = formatHeatmapCsv(sampleRows, channels, hmZ);
    const lines = csv.split('\n');
    expect(lines.length).toBe(5);
    expect(lines[0].startsWith('ClusterID,Label,Events,Pct,')).toBe(true);
  });
});
