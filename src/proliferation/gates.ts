// SPDX-License-Identifier: AGPL-3.0-only
// Pure, side-effect-free generation boundary & gate-count proliferation index mathematics.
// No React, Zustand, or DOM imports.
import { computeProliferationIndices } from './indices';
import { computeControlStats, gaussianBinIntegral, LOG10_2, prepareHistogram } from './model';
import type { ProlifFitResult, ProlifHistogram, ProlifIndices, UndividedControlStats } from './types';

export const GEN_GATE_PALETTE = [
  '#2563eb', // G0
  '#16a34a', // G1
  '#ea580c', // G2
  '#9333ea', // G3
  '#0891b2', // G4
  '#dc2626', // G5
  '#ca8a04', // G6
  '#db2777', // G7
  '#4f46e5', // G8
  '#059669', // G9
  '#d97706', // G10
  '#7c3aed', // G11
];

export const MIN_GEN_GATE_WIDTH_DECADE = 0.05;
export const CONTROL_GUIDE_SIGMA = 2.5;
export const CONTROL_MIN_COVERAGE_PCT = 95;

export type BoundaryState = 'model' | 'manual';

export interface ProlifBoundary {
  /** Boundary index i separating generation i (brighter, right) and i+1 (dimmer, left). */
  index: number;
  /** Boundary location in log10(linear fluorescence) units. */
  tLog10: number;
  /** Boundary location in linear fluorescence units (10^tLog10). */
  tLinear: number;
  /** Model-derived boundary in log10 units (for per-boundary reset). */
  modelTLog10: number;
  state: BoundaryState;
}

export interface ProlifGenGateSpec {
  generation: number;
  name: string;
  /** Lower bound in linear units (-Infinity or background floor for last generation). */
  minLinear: number;
  /** Upper bound in linear units (+Infinity for G0). */
  maxLinear: number;
  /** Lower bound in log10 units (-Infinity if open). */
  minLog10: number;
  /** Upper bound in log10 units (+Infinity if open). */
  maxLog10: number;
  color: string;
  loState: BoundaryState;
  hiState: BoundaryState;
  modelLoLinear: number;
  modelHiLinear: number;
}

export interface ControlGuideSummary {
  /** Control-derived advisory guide mu_c - 2.5 * sigma_c in log10 units. */
  guideLog10: number;
  /** Control-derived advisory guide in linear units. */
  guideLinear: number;
  /** Percentage of valid (>0) undivided control events falling inside G0 (>= g0MinLinear). */
  pctControlInG0: number;
  /** Count of valid undivided control events evaluated. */
  nControlValid: number;
  /** True when pctControlInG0 < 95%. */
  lowCoverageWarning: boolean;
}

export interface GenModelVsGateRow {
  generation: number;
  modelArea: number;
  gateCount: number;
  /** gateCount - modelArea */
  diff: number;
  /** Relative difference (gateCount - modelArea) / modelArea * 100, or NaN if modelArea <= 0 */
  pctDiff: number;
}

export interface GateIndicesResult {
  indices: ProlifIndices;
  perGen: GenModelVsGateRow[];
  warnings: string[];
}

/**
 * Solve for the equal-weighted-density boundary t_i in [muLo, muHi] between
 * generation i (mean muHi, width sigmaHi, area areaHi) and
 * generation i+1 (mean muLo, width sigmaLo, area areaLo):
 *
 *   A_i * phi((x - mu_i)/sigma_i)/sigma_i = A_{i+1} * phi((x - mu_{i+1})/sigma_{i+1})/sigma_{i+1}
 *
 * Equivalent to root of log-ratio:
 *   g(x) = ln(A_i / sigma_i) - 0.5 * ((x - mu_i) / sigma_i)^2
 *        - ln(A_{i+1} / sigma_{i+1}) + 0.5 * ((x - mu_{i+1}) / sigma_{i+1})^2
 *
 * Solved by bisection on [muLo, muHi]. Falls back to midpoint (muHi + muLo) / 2
 * if either area <= 0, sigma <= 0, or g does not change sign on [muLo, muHi].
 */
export function solveGenerationBoundary(
  muHi: number,
  sigmaHi: number,
  areaHi: number,
  muLo: number,
  sigmaLo: number,
  areaLo: number,
): number {
  const mid = 0.5 * (muHi + muLo);
  if (!(muHi > muLo) || !(sigmaHi > 0) || !(sigmaLo > 0) || !(areaHi > 0) || !(areaLo > 0)) {
    return mid;
  }
  const c = Math.log(areaHi / sigmaHi) - Math.log(areaLo / sigmaLo);
  const g = (x: number): number => {
    const zHi = (x - muHi) / sigmaHi;
    const zLo = (x - muLo) / sigmaLo;
    return c - 0.5 * zHi * zHi + 0.5 * zLo * zLo;
  };
  let lo = muLo;
  let hi = muHi;
  let fLo = g(lo);
  let fHi = g(hi);
  if (Math.abs(fLo) < 1e-14) return lo;
  if (Math.abs(fHi) < 1e-14) return hi;
  if (fLo * fHi > 0) {
    // No sign change on [muLo, muHi] (one component dominates across the entire interval) -> midpoint fallback
    return mid;
  }
  for (let iter = 0; iter < 80; iter++) {
    const m = 0.5 * (lo + hi);
    const fM = g(m);
    if (Math.abs(fM) < 1e-13 || hi - lo < 1e-12) return m;
    if ((fLo > 0 && fM > 0) || (fLo < 0 && fM < 0)) {
      lo = m;
      fLo = fM;
    } else {
      hi = m;
      fHi = fM;
    }
  }
  return 0.5 * (lo + hi);
}

/** Compute model-derived boundaries t_0 > t_1 > ... > t_{G-2} in log10 units from a fitted model. */
export function computeGenerationBoundaries(fit: ProlifFitResult): number[] {
  const { mu, sigma, areas } = fit.params;
  const G = mu.length;
  const out: number[] = [];
  for (let i = 0; i < G - 1; i++) {
    out.push(solveGenerationBoundary(mu[i], sigma[i], areas[i], mu[i + 1], sigma[i + 1], areas[i + 1]));
  }
  return out;
}

/**
 * Build contiguous non-overlapping generation gate specs from a proliferation fit:
 *   G0      = [t_0, +Inf)
 *   Gi      = [t_i, t_{i-1})  for 0 < i < G-1
 *   G(G-1)  = [backgroundFloor or -Inf, t_{G-2})
 *
 * If `preserveManual` is true and `existingBoundaries` are provided, any boundary in 'manual' state
 * is kept at its existing location while 'model' boundaries update to the newly fitted model.
 */
export function computeGenerationGateDefs(
  fit: ProlifFitResult,
  opts: {
    backgroundFloorLog10?: number | null;
    existingBoundaries?: { tLog10: number; state: BoundaryState }[];
    preserveManual?: boolean;
  } = {},
): { boundaries: ProlifBoundary[]; gates: ProlifGenGateSpec[] } {
  const modelT = computeGenerationBoundaries(fit);
  const G = fit.params.mu.length;
  const boundaries: ProlifBoundary[] = modelT.map((mt, i) => {
    const ex = opts.preserveManual ? opts.existingBoundaries?.[i] : undefined;
    const useManual = ex && ex.state === 'manual' && Number.isFinite(ex.tLog10);
    const tLog10 = useManual ? ex.tLog10 : mt;
    return {
      index: i,
      tLog10,
      tLinear: Math.pow(10, tLog10),
      modelTLog10: mt,
      state: useManual ? 'manual' : 'model',
    };
  });

  // Enforce strict descending ordering with minimum width when manual + model boundaries mix
  for (let i = 1; i < boundaries.length; i++) {
    const maxAllowed = boundaries[i - 1].tLog10 - MIN_GEN_GATE_WIDTH_DECADE;
    if (boundaries[i].tLog10 > maxAllowed) {
      boundaries[i].tLog10 = maxAllowed;
      boundaries[i].tLinear = Math.pow(10, maxAllowed);
    }
  }

  const hasFloor = typeof opts.backgroundFloorLog10 === 'number' && Number.isFinite(opts.backgroundFloorLog10);
  const floorLog10 = hasFloor ? opts.backgroundFloorLog10! : -Infinity;
  const floorLinear = hasFloor ? Math.pow(10, floorLog10) : -Infinity;

  const gates: ProlifGenGateSpec[] = [];
  for (let i = 0; i < G; i++) {
    const isFirst = i === 0;
    const isLast = i === G - 1;
    const hiB = isFirst ? null : boundaries[i - 1];
    const loB = isLast ? null : boundaries[i];
    const minLog10 = loB ? loB.tLog10 : floorLog10;
    const maxLog10 = hiB ? hiB.tLog10 : Infinity;
    const minLinear = loB ? loB.tLinear : floorLinear;
    const maxLinear = hiB ? hiB.tLinear : Infinity;
    gates.push({
      generation: i,
      name: `G${i}`,
      minLinear,
      maxLinear,
      minLog10,
      maxLog10,
      color: GEN_GATE_PALETTE[i % GEN_GATE_PALETTE.length],
      loState: loB ? loB.state : 'model',
      hiState: hiB ? hiB.state : 'model',
      modelLoLinear: loB ? Math.pow(10, loB.modelTLog10) : floorLinear,
      modelHiLinear: hiB ? Math.pow(10, hiB.modelTLog10) : Infinity,
    });
  }
  return { boundaries, gates };
}

/** Snap a log10 coordinate to the nearest histogram bin edge if `binEdges` is provided. */
export function snapToBinEdge(xLog10: number, binEdges?: Float64Array | number[] | null): number {
  if (!binEdges || !binEdges.length) return xLog10;
  let lo = 0;
  let hi = binEdges.length - 1;
  if (xLog10 <= binEdges[0]) return binEdges[0];
  if (xLog10 >= binEdges[hi]) return binEdges[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (binEdges[mid] <= xLog10) lo = mid;
    else hi = mid;
  }
  return Math.abs(xLog10 - binEdges[lo]) <= Math.abs(binEdges[hi] - xLog10) ? binEdges[lo] : binEdges[hi];
}

/**
 * Move boundary `boundaryIdx` (shared between Gi's min and G(i+1)'s max) to `targetLog10`.
 * - Enforces minimum gate width (`minWidthDecade`, default 0.05 decade).
 * - Optionally snaps to histogram `binEdges`.
 * - When `detach` is false (default), updates both Gi.min and G(i+1).max simultaneously so gates stay contiguous.
 * - When `detach` is true (Alt held), moves only `side` ('hi' = Gi's lower edge, 'lo' = G(i+1)'s upper edge),
 *   allowing gaps or overlaps.
 */
export function moveGenerationBoundary(
  gates: ProlifGenGateSpec[],
  boundaryIdx: number,
  targetLog10: number,
  opts: {
    minWidthDecade?: number;
    binEdges?: Float64Array | number[] | null;
    detach?: boolean;
    side?: 'hi' | 'lo';
  } = {},
): ProlifGenGateSpec[] {
  const minW = opts.minWidthDecade ?? MIN_GEN_GATE_WIDTH_DECADE;
  if (boundaryIdx < 0 || boundaryIdx >= gates.length - 1 || !Number.isFinite(targetLog10)) return gates;
  const snapped = opts.binEdges ? snapToBinEdge(targetLog10, opts.binEdges) : targetLog10;
  const next = gates.map((g) => ({ ...g }));
  const gHi = next[boundaryIdx]; // brighter generation Gi (lower edge is t_i)
  const gLo = next[boundaryIdx + 1]; // dimmer generation G(i+1) (upper edge is t_i)

  const upperLim = Number.isFinite(gHi.maxLog10) ? gHi.maxLog10 - minW : Infinity;
  const lowerLim = Number.isFinite(gLo.minLog10) ? gLo.minLog10 + minW : -Infinity;

  if (opts.detach) {
    const side = opts.side ?? 'hi';
    if (side === 'hi') {
      const clamped = Math.min(upperLim, snapped);
      gHi.minLog10 = clamped;
      gHi.minLinear = Math.pow(10, clamped);
      gHi.loState = 'manual';
    } else {
      const clamped = Math.max(lowerLim, snapped);
      gLo.maxLog10 = clamped;
      gLo.maxLinear = Math.pow(10, clamped);
      gLo.hiState = 'manual';
    }
    return next;
  }

  const clamped = Math.max(lowerLim, Math.min(upperLim, snapped));
  const lin = Math.pow(10, clamped);
  gHi.minLog10 = clamped;
  gHi.minLinear = lin;
  gHi.loState = 'manual';
  gLo.maxLog10 = clamped;
  gLo.maxLinear = lin;
  gLo.hiState = 'manual';
  return next;
}

/**
 * Redesign all generation gates (G0..G(n-1)) anchored to a new G0 lower boundary `targetT0Log10`
 * (e.g., when adjusting G0 on the undivided/unstimulated control sample).
 * Places each subsequent generation boundary at exact 2-fold dye-dilution steps:
 *   t_i = t0 - i * log10(2)
 * keeping every generation contiguous and non-overlapping while preserving the bottom floor on G(n-1).
 */
export function cascadeGenerationGatesFromG0(
  gates: ProlifGenGateSpec[],
  targetT0Log10: number,
  opts: {
    binEdges?: Float64Array | number[] | null;
    stepDecade?: number;
  } = {},
): ProlifGenGateSpec[] {
  if (gates.length < 2 || !Number.isFinite(targetT0Log10)) return gates;
  const t0 = opts.binEdges ? snapToBinEdge(targetT0Log10, opts.binEdges) : targetT0Log10;
  const step = opts.stepDecade && opts.stepDecade > 0 ? opts.stepDecade : LOG10_2;
  const n = gates.length;
  return gates.map((g, i) => {
    const isFirst = i === 0;
    const isLast = i === n - 1;
    const hiLog10 = isFirst ? Infinity : t0 - (i - 1) * step;
    let loLog10 = isLast ? g.minLog10 : t0 - i * step;
    let loLinear = isLast ? g.minLinear : Math.pow(10, loLog10);
    if (isLast && Number.isFinite(loLog10) && hiLog10 <= loLog10 + MIN_GEN_GATE_WIDTH_DECADE) {
      loLog10 = -Infinity;
      loLinear = -Infinity;
    }
    const hiLinear = isFirst ? Infinity : Math.pow(10, hiLog10);
    return {
      ...g,
      minLog10: loLog10,
      maxLog10: hiLog10,
      minLinear: loLinear,
      maxLinear: hiLinear,
      loState: isLast ? g.loState : 'manual',
      hiState: isFirst ? g.hiState : 'manual',
    };
  });
}

/**
 * Compute the advisory undivided-control guide (mu_c - 2.5 * sigma_c) and
 * percentage of valid undivided control events falling inside G0 (>= g0MinLinear).
 * Flags lowCoverageWarning when < 95%.
 */
export function computeControlGuide(
  control: UndividedControlStats,
  controlValuesLinear: Float32Array | number[],
  g0MinLinear: number,
): ControlGuideSummary {
  const guideLog10 = control.mu - CONTROL_GUIDE_SIGMA * control.sigma;
  const guideLinear = Math.pow(10, guideLog10);
  let valid = 0;
  let inside = 0;
  for (let i = 0; i < controlValuesLinear.length; i++) {
    const v = controlValuesLinear[i];
    if (Number.isFinite(v) && v > 0) {
      valid++;
      if (v >= g0MinLinear) inside++;
    }
  }
  const pctControlInG0 = valid > 0 ? (100 * inside) / valid : NaN;
  return {
    guideLog10,
    guideLinear,
    pctControlInG0,
    nControlValid: valid,
    lowCoverageWarning: Number.isFinite(pctControlInG0) && pctControlInG0 < CONTROL_MIN_COVERAGE_PCT,
  };
}

/**
 * Compute Roederer (2011) proliferation indices directly from hard generation gate counts N_i,
 * plus per-generation comparison against fitted model areas A_i.
 * Zero denominators produce NaN with an explicit warning reason.
 */
export function computeIndicesFromGateCounts(gateCounts: number[], modelAreas?: number[]): GateIndicesResult {
  const counts = gateCounts.map((c) => (Number.isFinite(c) && c >= 0 ? c : 0));
  const warnings: string[] = [];
  const indices = computeProliferationIndices(counts, [], []);
  const nTotal = counts.reduce((s, c) => s + c, 0);
  const pDivided = counts.slice(1).reduce((s, c, idx) => s + c / Math.pow(2, idx + 1), 0);
  if (nTotal <= 0) {
    warnings.push('Zero total events across generation gates (indices are NaN).');
  } else if (!(pDivided > 0)) {
    warnings.push('Zero divided events (G1+); Proliferation Index and Replication Index are NaN (zero denominator).');
  }
  const perGen: GenModelVsGateRow[] = counts.map((gateCount, i) => {
    const modelArea = modelAreas && i < modelAreas.length ? modelAreas[i] : NaN;
    const diff = Number.isFinite(modelArea) ? gateCount - modelArea : NaN;
    const pctDiff = Number.isFinite(modelArea) && modelArea > 1e-9 ? (100 * diff) / modelArea : NaN;
    return { generation: i, modelArea, gateCount, diff, pctDiff };
  });
  return { indices, perGen, warnings };
}

/**
 * Build contiguous generation gate specs G0..G(generations-1) directly from an unstimulated
 * control's G0 lower boundary `g0MinLog10`, stepping down by exact 2-fold (log10(2)) steps:
 *   G0      = [10^t0, +Inf)
 *   Gi      = [10^(t0 - i*step), 10^(t0 - (i-1)*step))   for 0 < i < G-1
 *   G(G-1)  = [backgroundFloor or -Inf, 10^(t0 - (G-2)*step))
 */
export function buildGenerationGatesFromControlG0(
  g0MinLog10: number,
  generations: number,
  opts: {
    backgroundFloorLog10?: number | null;
    stepDecade?: number;
    state?: BoundaryState;
  } = {},
): ProlifGenGateSpec[] {
  const G = Math.max(2, Math.min(12, Math.round(generations)));
  if (!Number.isFinite(g0MinLog10)) return [];
  const step = opts.stepDecade && opts.stepDecade > 0 ? opts.stepDecade : LOG10_2;
  const state: BoundaryState = opts.state ?? 'model';
  const hasFloor = typeof opts.backgroundFloorLog10 === 'number' && Number.isFinite(opts.backgroundFloorLog10);
  const floorLog10 = hasFloor ? opts.backgroundFloorLog10! : -Infinity;
  const floorLinear = hasFloor ? Math.pow(10, floorLog10) : -Infinity;

  const gates: ProlifGenGateSpec[] = [];
  for (let i = 0; i < G; i++) {
    const isFirst = i === 0;
    const isLast = i === G - 1;
    const maxLog10 = isFirst ? Infinity : g0MinLog10 - (i - 1) * step;
    let minLog10 = isLast ? floorLog10 : g0MinLog10 - i * step;
    let minLinear = isLast ? floorLinear : Math.pow(10, minLog10);
    if (isLast && Number.isFinite(minLog10) && maxLog10 <= minLog10 + MIN_GEN_GATE_WIDTH_DECADE) {
      minLog10 = -Infinity;
      minLinear = -Infinity;
    }
    const maxLinear = isFirst ? Infinity : Math.pow(10, maxLog10);
    gates.push({
      generation: i,
      name: `G${i}`,
      minLinear,
      maxLinear,
      minLog10,
      maxLog10,
      color: GEN_GATE_PALETTE[i % GEN_GATE_PALETTE.length],
      loState: isLast ? 'model' : state,
      hiState: isFirst ? 'model' : state,
      modelLoLinear: minLinear,
      modelHiLinear: maxLinear,
    });
  }
  return gates;
}

export interface ControlPeakModel {
  stats: UndividedControlStats;
  histogram: ProlifHistogram;
  /** Expected single-Gaussian counts per histogram bin. */
  expected: Float64Array;
  /** Default G0 lower boundary mu_c - 2.5 * sigma_c in log10 units. */
  defaultG0Log10: number;
  /** Default G0 lower boundary in linear fluorescence units. */
  defaultG0Linear: number;
}

/**
 * Fit a single undivided-control peak model in log10 space (robust median mu_c and 1.4826*MAD sigma_c),
 * returning its histogram, fitted single-Gaussian curve, and default G0 lower threshold (mu_c - 2.5*sigma_c).
 */
export function fitControlPeakModel(
  linearValues: ArrayLike<number>,
  bins = 128,
): ControlPeakModel | null {
  const stats = computeControlStats(linearValues);
  if (stats.nValid < 5 || !Number.isFinite(stats.mu)) return null;
  const sigma = Number.isFinite(stats.sigma) && stats.sigma > 1e-4 ? stats.sigma : 0.05;
  const hist = prepareHistogram(linearValues, { bins });
  if (hist.nModeled <= 0) return null;

  // Ensure the histogram grid comfortably spans at least [mu - 4.2*sigma, mu + 3.5*sigma]
  // so the user can see and drag the G0 boundary cleanly on the control plot.
  const desiredMin = Math.min(hist.minX, stats.mu - Math.max(0.6, 4.2 * sigma));
  const desiredMax = Math.max(hist.maxX, stats.mu + Math.max(0.4, 3.5 * sigma));
  const B = hist.binCount;
  const edges = new Float64Array(B + 1);
  const counts = new Float64Array(B);
  const span = Math.max(1e-4, desiredMax - desiredMin);
  const dx = span / B;
  for (let b = 0; b <= B; b++) edges[b] = b === B ? desiredMax : desiredMin + b * dx;
  const invDx = B / span;
  let nModeled = 0;
  for (let i = 0; i < linearValues.length; i++) {
    const v = linearValues[i];
    if (!(v > 0) || !Number.isFinite(v)) continue;
    const x = Math.log10(v);
    if (x < desiredMin || x > desiredMax) continue;
    const b = Math.max(0, Math.min(B - 1, Math.floor((x - desiredMin) * invDx)));
    counts[b] += 1;
    nModeled++;
  }
  const expected = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    expected[b] = nModeled * gaussianBinIntegral(edges[b], edges[b + 1], stats.mu, sigma);
  }
  const defaultG0Log10 = stats.mu - CONTROL_GUIDE_SIGMA * sigma;
  return {
    stats: { ...stats, sigma },
    histogram: {
      ...hist,
      edges,
      counts,
      nModeled,
      minX: desiredMin,
      maxX: desiredMax,
    },
    expected,
    defaultG0Log10,
    defaultG0Linear: Math.pow(10, defaultG0Log10),
  };
}

