// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Proliferation indices following Roederer (2011), Cytometry Part A 79A:95-101.
// Pure TypeScript, side-effect-free, no React/zustand imports.

import type { GenerationRow, IndexKey, ProlifIndices } from './types';

/**
 * Compute Roederer (2011) proliferation indices and per-generation cohort table (Section 5).
 *
 * Let N_i = max(0, A_i) be the current cell count in generation i = 0..G-1.
 * Precursor cohort:  P_i = N_i / 2^i
 * Totals:            N_total = sum_{i>=0} N_i,  P_total = sum_{i>=0} P_i
 *
 * - Division Index (DI)      = sum_{i>=0} i * P_i / P_total
 * - % Divided                = 100 * sum_{i>=1} P_i / P_total
 * - Proliferation Index (PI) = sum_{i>=1} i * P_i / sum_{i>=1} P_i
 * - Expansion Index (EI)     = N_total / P_total
 * - Replication Index (RI)   = sum_{i>=1} N_i / sum_{i>=1} P_i
 * - % Dividing               = 100 * sum_{i>=1} N_i / N_total
 *
 * All divisions are guarded: a zero denominator returns NaN with an explicit reason string.
 */
export function computeProliferationIndices(
  areas: ArrayLike<number>,
  mu: ArrayLike<number>,
  sigma: ArrayLike<number>,
): ProlifIndices {
  const G = areas.length;
  const reasons: Partial<Record<IndexKey, string>> = {};

  let nTotal = 0;
  let pTotal = 0;
  let nDivided = 0;
  let pDivided = 0;
  let weightedDivisions = 0;

  const cleanN = new Float64Array(G);
  const precursors = new Float64Array(G);

  for (let i = 0; i < G; i++) {
    const raw = areas[i];
    const ni = Number.isFinite(raw) && raw > 0 ? raw : 0;
    const pi = ni / Math.pow(2, i);
    cleanN[i] = ni;
    precursors[i] = pi;
    nTotal += ni;
    pTotal += pi;
    if (i >= 1) {
      nDivided += ni;
      pDivided += pi;
      weightedDivisions += i * pi;
    }
  }

  let divisionIndex = NaN;
  let percentDivided = NaN;
  let expansionIndex = NaN;
  if (pTotal > 0) {
    divisionIndex = weightedDivisions / pTotal;
    percentDivided = (100 * pDivided) / pTotal;
    expansionIndex = nTotal / pTotal;
  } else {
    const msg = 'Total precursor cohort P_total is 0 (no modelled events).';
    reasons.divisionIndex = msg;
    reasons.percentDivided = msg;
    reasons.expansionIndex = msg;
  }

  let proliferationIndex = NaN;
  let replicationIndex = NaN;
  if (pDivided > 0) {
    proliferationIndex = weightedDivisions / pDivided;
    replicationIndex = nDivided / pDivided;
  } else {
    const msg = 'No divided cells (sum_{i>=1} P_i is 0).';
    reasons.proliferationIndex = msg;
    reasons.replicationIndex = msg;
  }

  let percentDividing = NaN;
  if (nTotal > 0) {
    percentDividing = (100 * nDivided) / nTotal;
  } else {
    reasons.percentDividing = 'Total modelled events N_total is 0.';
  }

  const generations: GenerationRow[] = [];
  for (let i = 0; i < G; i++) {
    generations.push({
      generation: i,
      mu: i < mu.length ? mu[i] : NaN,
      sigma: i < sigma.length ? sigma[i] : NaN,
      count: cleanN[i],
      percentOfTotal: nTotal > 0 ? (100 * cleanN[i]) / nTotal : NaN,
      precursors: precursors[i],
    });
  }

  return {
    divisionIndex,
    percentDivided,
    proliferationIndex,
    expansionIndex,
    replicationIndex,
    percentDividing,
    nTotal,
    pTotal,
    generations,
    reasons,
  };
}
