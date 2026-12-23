// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Variable-projection dye-dilution proliferation fitter, Nelder-Mead,
// Poisson NLL polish, Auto-G BIC selection, and parametric bootstrap.
// Pure TypeScript, side-effect-free, no React/zustand imports.

import { computeProliferationIndices } from './indices';
import {
  buildDesignMatrix,
  computeExpectedCounts,
  computeGenerationCurves,
  computeGoodnessOfFit,
  LOG10_2,
  peakCenter,
  peakSigma,
  poissonNll,
  prepareHistogram,
  sortedQuantile,
} from './model';
import { weightedNnls } from './nnls';
import type {
  BicModelEntry,
  ProlifBootstrapCI,
  ProlifFitResult,
  ProlifHistogram,
  ProlifModelParams,
  ProlifOptions,
  ProlifWarning,
  WidthMode,
} from './types';

// ---------------------------------------------------------------------------
// Parameter box bounds (Section 3c)
// ---------------------------------------------------------------------------

export const SIGMA0_MIN = 0.015;
export const SIGMA0_MAX = 0.20;
export const S_MIN = 0.0;
export const S_MAX = 0.10;
export const MU0_HALF_RANGE = 0.30;
export const DEFAULT_GENERATIONS = 8;
export const MIN_GENERATIONS = 3;
export const MAX_GENERATIONS = 12;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------
// Nelder-Mead simplex optimizer (Section 3c)
// Lagarias et al. (1998) standard coefficients: alpha=1, gamma=2, rho=0.5, sigma=0.5.
// ---------------------------------------------------------------------------

export interface NelderMeadOptions {
  /** Initial simplex step per coordinate (defaults to max(0.05*|x_i|, 0.0025)). */
  step?: number[];
  /** Optional lower bounds per coordinate. */
  lower?: number[];
  /** Optional upper bounds per coordinate. */
  upper?: number[];
  /** Maximum objective evaluations (default 600). */
  maxEval?: number;
  /** Function-value spread tolerance for convergence (default 1e-10). */
  fTol?: number;
  /** Parameter-space spread tolerance for convergence (default 1e-8). */
  xTol?: number;
}

export interface NelderMeadResult {
  x: number[];
  fx: number;
  evals: number;
  converged: boolean;
}

/**
 * Minimize a continuous objective f(x) using the Nelder-Mead downhill simplex method.
 * Optional box bounds [lower, upper] are enforced via exact projection + quadratic exterior penalty
 * so optimum values may cleanly attain boundary points (e.g., s = 0).
 */
export function nelderMead(fn: (x: number[]) => number, x0: number[], opts: NelderMeadOptions = {}): NelderMeadResult {
  const n = x0.length;
  const lower = opts.lower;
  const upper = opts.upper;
  const maxEval = opts.maxEval ?? Math.max(400, 250 * n);
  const fTol = opts.fTol ?? 1e-10;
  const xTol = opts.xTol ?? 1e-8;

  const project = (v: number[]): number[] => {
    if (!lower && !upper) return v.slice();
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      let xi = v[i];
      if (lower && xi < lower[i]) xi = lower[i];
      if (upper && xi > upper[i]) xi = upper[i];
      out[i] = xi;
    }
    return out;
  };

  let evals = 0;
  const evalObj = (v: number[]): number => {
    evals++;
    if (!lower && !upper) return fn(v);
    let penalty = 0;
    const clamped = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      let xi = v[i];
      if (lower && xi < lower[i]) {
        const d = lower[i] - xi;
        penalty += d * d;
        xi = lower[i];
      } else if (upper && xi > upper[i]) {
        const d = xi - upper[i];
        penalty += d * d;
        xi = upper[i];
      }
      clamped[i] = xi;
    }
    const base = fn(clamped);
    if (penalty > 0) {
      const scale = Math.max(1, Math.abs(base));
      return base + 1e8 * scale * penalty + 1e4 * scale * Math.sqrt(penalty);
    }
    return base;
  };

  if (n === 0) {
    return { x: [], fx: evalObj([]), evals, converged: true };
  }

  // Construct initial simplex of n+1 vertices
  const start = project(x0);
  const simplex: { x: number[]; fx: number }[] = [{ x: start, fx: evalObj(start) }];
  for (let i = 0; i < n; i++) {
    const v = start.slice();
    let delta = opts.step?.[i] ?? (Math.abs(start[i]) > 1e-6 ? 0.05 * Math.abs(start[i]) : 0.0025);
    if (upper && lower) {
      const span = upper[i] - lower[i];
      if (delta > 0.25 * span) delta = 0.25 * span;
      if (v[i] + delta > upper[i]) delta = -delta;
      v[i] = clamp(v[i] + delta, lower[i], upper[i]);
    } else {
      v[i] += delta;
    }
    simplex.push({ x: v, fx: evalObj(v) });
  }

  const alpha = 1.0;
  const gamma = 2.0;
  const rho = 0.5;
  const shrink = 0.5;
  let converged = false;

  const centroid = new Array<number>(n);
  const xr = new Array<number>(n);
  const xe = new Array<number>(n);
  const xc = new Array<number>(n);

  while (evals < maxEval) {
    simplex.sort((a, b) => a.fx - b.fx);
    const best = simplex[0];
    const worst = simplex[n];
    const secondWorst = simplex[n - 1];

    // Check convergence on both function spread and simplex diameter
    const fSpread = Math.abs(worst.fx - best.fx);
    let maxDist = 0;
    for (let k = 1; k <= n; k++) {
      for (let i = 0; i < n; i++) {
        const d = Math.abs(simplex[k].x[i] - best.x[i]);
        if (d > maxDist) maxDist = d;
      }
    }
    if (fSpread <= fTol * Math.max(1, Math.abs(best.fx)) && maxDist <= xTol) {
      converged = true;
      break;
    }

    // Centroid of best n vertices
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < n; k++) s += simplex[k].x[i];
      centroid[i] = s / n;
    }

    // Reflection
    for (let i = 0; i < n; i++) xr[i] = centroid[i] + alpha * (centroid[i] - worst.x[i]);
    const fr = evalObj(xr);

    if (fr < best.fx) {
      // Expansion
      for (let i = 0; i < n; i++) xe[i] = centroid[i] + gamma * (xr[i] - centroid[i]);
      const fe = evalObj(xe);
      if (fe < fr) {
        simplex[n] = { x: xe.slice(), fx: fe };
      } else {
        simplex[n] = { x: xr.slice(), fx: fr };
      }
      continue;
    }

    if (fr < secondWorst.fx) {
      simplex[n] = { x: xr.slice(), fx: fr };
      continue;
    }

    // Contraction (outside or inside)
    if (fr < worst.fx) {
      for (let i = 0; i < n; i++) xc[i] = centroid[i] + rho * (xr[i] - centroid[i]);
      const fc = evalObj(xc);
      if (fc <= fr) {
        simplex[n] = { x: xc.slice(), fx: fc };
        continue;
      }
    } else {
      for (let i = 0; i < n; i++) xc[i] = centroid[i] - rho * (centroid[i] - worst.x[i]);
      const fc = evalObj(xc);
      if (fc < worst.fx) {
        simplex[n] = { x: xc.slice(), fx: fc };
        continue;
      }
    }

    // Shrink towards best vertex
    for (let k = 1; k <= n; k++) {
      const vx = new Array<number>(n);
      for (let i = 0; i < n; i++) vx[i] = best.x[i] + shrink * (simplex[k].x[i] - best.x[i]);
      simplex[k] = { x: vx, fx: evalObj(vx) };
    }
  }

  simplex.sort((a, b) => a.fx - b.fx);
  const bestX = project(simplex[0].x);
  return {
    x: bestX,
    fx: fn(bestX),
    evals,
    converged,
  };
}

// ---------------------------------------------------------------------------
// Initial guess from smoothed histogram (Section 3)
// ---------------------------------------------------------------------------

/**
 * Smooth histogram counts with a Gaussian kernel of width sigmaBins (default 2 bins),
 * and return the brightest (right-most) local maximum exceeding 5% of the global maximum.
 */
export function estimateInitialPeak(hist: ProlifHistogram, sigmaBins = 2): { muInit: number; sigmaInit: number } {
  const B = hist.binCount;
  const c = hist.counts;
  const radius = Math.max(1, Math.ceil(3 * sigmaBins));
  const kernel = new Float64Array(2 * radius + 1);
  for (let k = -radius; k <= radius; k++) {
    kernel[k + radius] = Math.exp(-0.5 * (k / sigmaBins) ** 2);
  }

  const smooth = new Float64Array(B);
  let globalMax = 0;
  let globalMaxBin = 0;
  for (let b = 0; b < B; b++) {
    let num = 0;
    let den = 0;
    const kStart = Math.max(-radius, -b);
    const kEnd = Math.min(radius, B - 1 - b);
    for (let k = kStart; k <= kEnd; k++) {
      const w = kernel[k + radius];
      num += w * c[b + k];
      den += w;
    }
    const val = den > 0 ? num / den : 0;
    smooth[b] = val;
    if (val > globalMax) {
      globalMax = val;
      globalMaxBin = b;
    }
  }

  const thresh = 0.05 * globalMax;
  let chosenBin = globalMaxBin;

  // Scan from right-most (brightest) bin downward for the first local maximum > 5% of globalMax
  for (let b = B - 1; b >= 0; b--) {
    const v = smooth[b];
    if (v <= thresh) continue;
    const left = b > 0 ? smooth[b - 1] : -Infinity;
    const right = b < B - 1 ? smooth[b + 1] : -Infinity;
    if (v >= left && v > right) {
      chosenBin = b;
      break;
    }
    if (b === B - 1 && v >= left) {
      chosenBin = b;
      break;
    }
  }

  const muInit = 0.5 * (hist.edges[chosenBin] + hist.edges[chosenBin + 1]);
  return { muInit, sigmaInit: 0.06 };
}

// ---------------------------------------------------------------------------
// Poisson-MLE inner solver (multiplicative EM) for NLL polish (Section 3d)
// ---------------------------------------------------------------------------

/**
 * Given fixed design matrix M (B x G) and initial non-negative areas A,
 * refine A >= 0 to minimise the exact Poisson NLL using monotonic multiplicative EM updates
 * (Vardi, Shepp & Kaufman 1985):
 *   A_i <- A_i * [ sum_b M[b,i] * (c_b / max(m_b, 1e-9)) ] / [ sum_b M[b,i] ].
 */
function refineAreasPoissonEm(
  M: Float64Array,
  counts: Float64Array,
  B: number,
  G: number,
  initAreas: Float64Array,
  iters = 25,
): Float64Array {
  const A = new Float64Array(G);
  const colSums = new Float64Array(G);
  for (let i = 0; i < G; i++) {
    let s = 0;
    for (let b = 0; b < B; b++) s += M[b * G + i];
    colSums[i] = s;
    // Seed tiny floor so any zeroed component can still enter if Poisson NLL prefers it
    A[i] = initAreas[i] > 1e-6 ? initAreas[i] : 1e-6;
  }

  const expected = new Float64Array(B);
  const ratios = new Float64Array(B);

  for (let iter = 0; iter < iters; iter++) {
    computeExpectedCounts(M, B, G, A, expected);
    for (let b = 0; b < B; b++) {
      const mb = expected[b] > 1e-9 ? expected[b] : 1e-9;
      ratios[b] = counts[b] / mb;
    }
    let maxRelChange = 0;
    for (let i = 0; i < G; i++) {
      const denom = colSums[i];
      if (denom <= 1e-12) {
        A[i] = 0;
        continue;
      }
      let num = 0;
      for (let b = 0; b < B; b++) {
        num += M[b * G + i] * ratios[b];
      }
      const next = A[i] * (num / denom);
      const diff = Math.abs(next - A[i]) / Math.max(1, A[i]);
      if (diff > maxRelChange) maxRelChange = diff;
      A[i] = next;
    }
    if (maxRelChange < 1e-7) break;
  }

  // Zero out negligible numerical dust (< 1e-4 events)
  for (let i = 0; i < G; i++) {
    if (A[i] < 1e-4) A[i] = 0;
  }
  return A;
}

// ---------------------------------------------------------------------------
// Core single-G histogram fit (Variable Projection + Poisson NLL polish)
// ---------------------------------------------------------------------------

interface SingleFitInternalOptions {
  generations: number;
  widthMode: WidthMode;
  lockGen0: boolean;
  control?: { mu: number; sigma: number } | null;
  backgroundFloor?: number | null;
  muInit: number;
  sigmaInit: number;
  initSource: 'control' | 'auto';
  /** Faster warm-start mode for parametric bootstrap replicates. */
  warmStart?: { mu0: number; sigma0: number; s: number };
  baseWarnings?: ProlifWarning[];
}

function fitSingleG(hist: ProlifHistogram, cfg: SingleFitInternalOptions): ProlifFitResult {
  const B = hist.binCount;
  const counts = hist.counts;
  const edges = hist.edges;
  const G = cfg.generations;
  const widthMode = cfg.widthMode;
  const gen0Locked = cfg.lockGen0 && !!cfg.control && Number.isFinite(cfg.control.mu);

  // Poisson-like weights w_b = 1 / max(c_b, 1) (Section 3b)
  const weights = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    weights[b] = 1 / (counts[b] > 1 ? counts[b] : 1);
  }

  // Parameter box bounds (Section 3c)
  const muLo = cfg.muInit - MU0_HALF_RANGE;
  const muHi = cfg.muInit + MU0_HALF_RANGE;
  const bounds = {
    mu0: [muLo, muHi] as [number, number],
    sigma0: [SIGMA0_MIN, SIGMA0_MAX] as [number, number],
    s: [S_MIN, S_MAX] as [number, number],
  };

  const fixedMu0 = gen0Locked ? cfg.control!.mu : cfg.muInit;
  const fixedSigma0 = gen0Locked ? clamp(cfg.control!.sigma, SIGMA0_MIN, SIGMA0_MAX) : clamp(cfg.sigmaInit, SIGMA0_MIN, SIGMA0_MAX);

  const designScratch = new Float64Array(B * G);

  // Evaluate variable-projection objective for a given theta vector
  const unpackTheta = (theta: number[]): { mu0: number; sigma0: number; s: number } => {
    if (gen0Locked) {
      return {
        mu0: fixedMu0,
        sigma0: fixedSigma0,
        s: widthMode === 'growing' ? clamp(theta[0] ?? 0, S_MIN, S_MAX) : 0,
      };
    }
    return {
      mu0: clamp(theta[0], muLo, muHi),
      sigma0: clamp(theta[1], SIGMA0_MIN, SIGMA0_MAX),
      s: widthMode === 'growing' ? clamp(theta[2] ?? 0, S_MIN, S_MAX) : 0,
    };
  };

  const vpObjective = (theta: number[]): number => {
    const { mu0, sigma0, s } = unpackTheta(theta);
    buildDesignMatrix(edges, B, mu0, sigma0, s, G, widthMode, designScratch);
    return weightedNnls(designScratch, B, G, counts, weights).residualNormSq;
  };

  // Determine lower/upper bounds and 5 multi-starts (Section 3c)
  let bestTheta: number[] = [];
  let bestWrss = Infinity;

  if (gen0Locked && widthMode === 'common') {
    bestTheta = [];
    bestWrss = vpObjective([]);
  } else if (gen0Locked && widthMode === 'growing') {
    const starts = cfg.warmStart ? [[cfg.warmStart.s]] : [[0.0], [0.01], [0.025], [0.05], [0.08]];
    for (const s0 of starts) {
      const res = nelderMead(vpObjective, s0, {
        lower: [S_MIN],
        upper: [S_MAX],
        step: [0.015],
        maxEval: cfg.warmStart ? 120 : 250,
        fTol: 1e-8,
        xTol: 1e-6,
      });
      if (res.fx < bestWrss) {
        bestWrss = res.fx;
        bestTheta = res.x;
      }
    }
  } else {
    const lower = widthMode === 'growing' ? [muLo, SIGMA0_MIN, S_MIN] : [muLo, SIGMA0_MIN];
    const upper = widthMode === 'growing' ? [muHi, SIGMA0_MAX, S_MAX] : [muHi, SIGMA0_MAX];
    const step = widthMode === 'growing' ? [0.04, 0.015, 0.015] : [0.04, 0.015];

    const sig0 = clamp(cfg.sigmaInit, SIGMA0_MIN + 0.005, SIGMA0_MAX - 0.005);
    const starts: number[][] = cfg.warmStart
      ? [
          widthMode === 'growing'
            ? [cfg.warmStart.mu0, cfg.warmStart.sigma0, cfg.warmStart.s]
            : [cfg.warmStart.mu0, cfg.warmStart.sigma0],
        ]
      : widthMode === 'growing'
        ? [
            [cfg.muInit, sig0, 0.01],
            [clamp(cfg.muInit - 0.07, muLo, muHi), clamp(sig0 * 0.75, SIGMA0_MIN, SIGMA0_MAX), 0.005],
            [clamp(cfg.muInit + 0.07, muLo, muHi), clamp(sig0 * 1.35, SIGMA0_MIN, SIGMA0_MAX), 0.02],
            [clamp(cfg.muInit - 0.14, muLo, muHi), 0.095, 0.03],
            [clamp(cfg.muInit + 0.14, muLo, muHi), 0.04, 0.0],
          ]
        : [
            [cfg.muInit, sig0],
            [clamp(cfg.muInit - 0.07, muLo, muHi), clamp(sig0 * 0.75, SIGMA0_MIN, SIGMA0_MAX)],
            [clamp(cfg.muInit + 0.07, muLo, muHi), clamp(sig0 * 1.35, SIGMA0_MIN, SIGMA0_MAX)],
            [clamp(cfg.muInit - 0.14, muLo, muHi), 0.095],
            [clamp(cfg.muInit + 0.14, muLo, muHi), 0.04],
          ];

    const maxEval = cfg.warmStart ? 200 : 450;
    for (const st of starts) {
      const res = nelderMead(vpObjective, st, {
        lower,
        upper,
        step,
        maxEval,
        fTol: 1e-8,
        xTol: 1e-6,
      });
      if (res.fx < bestWrss) {
        bestWrss = res.fx;
        bestTheta = res.x;
      }
    }
  }

  // Recover variable-projection solution (theta, A)
  let { mu0, sigma0, s } = unpackTheta(bestTheta);
  let M = buildDesignMatrix(edges, B, mu0, sigma0, s, G, widthMode);
  let areas = weightedNnls(M, B, G, counts, weights).x;
  let expected = computeExpectedCounts(M, B, G, areas);
  const vpNll = poissonNll(counts, expected, B);

  // Section 3d: Final polish minimising Poisson NLL over ALL parameters (theta and A)
  // Keep polished solution strictly if NLL decreases.
  const nllScratchM = new Float64Array(B * G);
  const nllScratchE = new Float64Array(B);

  const evalPoissonProfile = (theta: number[]): { nll: number; areas: Float64Array } => {
    const p = unpackTheta(theta);
    buildDesignMatrix(edges, B, p.mu0, p.sigma0, p.s, G, widthMode, nllScratchM);
    const nnlsA = weightedNnls(nllScratchM, B, G, counts, weights).x;
    const emA = refineAreasPoissonEm(nllScratchM, counts, B, G, nnlsA, cfg.warmStart ? 15 : 30);
    computeExpectedCounts(nllScratchM, B, G, emA, nllScratchE);
    return { nll: poissonNll(counts, nllScratchE, B), areas: emA };
  };

  let polishedTheta = bestTheta;
  if (bestTheta.length > 0) {
    const lower = gen0Locked
      ? [S_MIN]
      : widthMode === 'growing'
        ? [muLo, SIGMA0_MIN, S_MIN]
        : [muLo, SIGMA0_MIN];
    const upper = gen0Locked
      ? [S_MAX]
      : widthMode === 'growing'
        ? [muHi, SIGMA0_MAX, S_MAX]
        : [muHi, SIGMA0_MAX];
    const step = gen0Locked ? [0.006] : widthMode === 'growing' ? [0.01, 0.005, 0.005] : [0.01, 0.005];

    const nmPolish = nelderMead((th) => evalPoissonProfile(th).nll, bestTheta, {
      lower,
      upper,
      step,
      maxEval: cfg.warmStart ? 80 : 180,
      fTol: 1e-8,
      xTol: 1e-6,
    });
    polishedTheta = nmPolish.x;
  }

  const candParams = unpackTheta(polishedTheta);
  const candM = buildDesignMatrix(edges, B, candParams.mu0, candParams.sigma0, candParams.s, G, widthMode);
  const candInitA = weightedNnls(candM, B, G, counts, weights).x;
  const candAreas = refineAreasPoissonEm(candM, counts, B, G, candInitA, cfg.warmStart ? 30 : 60);
  const candExpected = computeExpectedCounts(candM, B, G, candAreas);
  const candNll = poissonNll(counts, candExpected, B);

  if (candNll < vpNll) {
    mu0 = candParams.mu0;
    sigma0 = candParams.sigma0;
    s = candParams.s;
    M = candM;
    areas = candAreas;
    expected = candExpected;
  }

  // Build final parameter summary, curves, goodness-of-fit, and Roederer indices
  const mus: number[] = [];
  const sigmas: number[] = [];
  const areaArr: number[] = [];
  for (let i = 0; i < G; i++) {
    mus.push(peakCenter(mu0, i));
    sigmas.push(peakSigma(sigma0, s, i, widthMode));
    areaArr.push(areas[i]);
  }

  const params: ProlifModelParams = {
    mu0,
    sigma0,
    s,
    generations: G,
    widthMode,
    gen0Locked,
    mu: mus,
    sigma: sigmas,
    areas: areaArr,
  };

  const freeThetaCount = (gen0Locked ? 0 : 2) + (widthMode === 'growing' ? 1 : 0);
  const paramCount = freeThetaCount + G;
  const gof = computeGoodnessOfFit(counts, expected, B, paramCount);
  const generationCurves = computeGenerationCurves(M, B, G, areas);
  const indices = computeProliferationIndices(areaArr, mus, sigmas);

  // Section 4: Diagnostic and reliability warnings
  const warnings: ProlifWarning[] = [...(cfg.baseWarnings ?? [])];
  let unreliable = false;
  const BOUND_EPS = 1e-4;

  if (!gen0Locked && (sigma0 <= SIGMA0_MIN + BOUND_EPS || sigma0 >= SIGMA0_MAX - BOUND_EPS)) {
    unreliable = true;
    warnings.push({
      code: 'sigma_at_bound',
      severity: 'unreliable',
      message: `Peak width sigma_0 (${sigma0.toFixed(4)}) hit a parameter bound [${SIGMA0_MIN}, ${SIGMA0_MAX}].`,
    });
  }
  if (widthMode === 'growing' && s >= S_MAX - BOUND_EPS) {
    unreliable = true;
    warnings.push({
      code: 'sigma_at_bound',
      severity: 'unreliable',
      message: `Broadening parameter s (${s.toFixed(4)}) hit its upper bound (${S_MAX}).`,
    });
  }
  if (!gen0Locked && (mu0 <= muLo + BOUND_EPS || mu0 >= muHi - BOUND_EPS)) {
    unreliable = true;
    warnings.push({
      code: 'mu0_at_bound',
      severity: 'unreliable',
      message: `Generation 0 peak centre mu_0 (${mu0.toFixed(3)}) hit a search bound [${muLo.toFixed(3)}, ${muHi.toFixed(3)}].`,
    });
  }
  if (gof.chi2Red > 5) {
    unreliable = true;
    warnings.push({
      code: 'high_chi2',
      severity: 'unreliable',
      message: `Reduced Pearson chi-squared is elevated (${gof.chi2Red.toFixed(2)} > 5); inspect residuals and controls.`,
    });
  }
  if (!cfg.control && indices.nTotal > 0 && areaArr[0] / indices.nTotal < 0.01) {
    unreliable = true;
    warnings.push({
      code: 'gen0_low_mass',
      severity: 'unreliable',
      message: `Generation 0 contains < 1% of modelled mass (${((100 * areaArr[0]) / indices.nTotal).toFixed(2)}%) with no undivided control; peak 0 may not be identified.`,
    });
  }

  return {
    ok: true,
    histogram: hist,
    params,
    expected,
    generationCurves,
    residuals: gof.residuals,
    chi2Red: gof.chi2Red,
    r2: gof.r2,
    nll: gof.nll,
    bic: gof.bic,
    paramCount,
    unreliable,
    warnings,
    indices,
    initSource: cfg.initSource,
    muInit: cfg.muInit,
    sigmaInit: cfg.sigmaInit,
    bounds,
  };
}

// ---------------------------------------------------------------------------
// Public entry point: fitProliferation (Sections 1-5)
// ---------------------------------------------------------------------------

/** Build an empty/failed fit result for edge cases (empty gate or all values <= 0). */
function failedResult(hist: ProlifHistogram, widthMode: WidthMode, generations: number, message: string, warnings: ProlifWarning[]): ProlifFitResult {
  const zeros = new Float64Array(hist.binCount);
  return {
    ok: false,
    error: message,
    histogram: hist,
    params: {
      mu0: NaN,
      sigma0: NaN,
      s: 0,
      generations,
      widthMode,
      gen0Locked: false,
      mu: [],
      sigma: [],
      areas: [],
    },
    expected: zeros,
    generationCurves: [],
    residuals: zeros,
    chi2Red: NaN,
    r2: NaN,
    nll: NaN,
    bic: NaN,
    paramCount: 0,
    unreliable: true,
    warnings,
    indices: computeProliferationIndices([], [], []),
    initSource: 'auto',
    muInit: NaN,
    sigmaInit: NaN,
    bounds: {
      mu0: [NaN, NaN],
      sigma0: [SIGMA0_MIN, SIGMA0_MAX],
      s: [S_MIN, S_MAX],
    },
  };
}

/**
 * Fit the CFSE / CellTrace Violet dye-dilution proliferation model to linear-scale
 * fluorescence values of a gated population.
 */
export function fitProliferation(linearValues: ArrayLike<number>, options: ProlifOptions = {}): ProlifFitResult {
  const widthMode: WidthMode = options.widthMode ?? 'common';
  const requestedG = clamp(Math.round(options.generations ?? DEFAULT_GENERATIONS), MIN_GENERATIONS, MAX_GENERATIONS);
  const autoG = Boolean(options.autoG);
  const maxG = clamp(Math.round(options.maxGenerations ?? MAX_GENERATIONS), MIN_GENERATIONS, MAX_GENERATIONS);
  const bg = options.backgroundFloor != null && Number.isFinite(options.backgroundFloor) ? options.backgroundFloor : null;

  const hist = prepareHistogram(linearValues, {
    bins: options.bins ?? 256,
    backgroundFloor: bg,
  });

  const baseWarnings: ProlifWarning[] = [];

  if (hist.nExcludedNonPositive > 0) {
    baseWarnings.push({
      code: 'non_positive_excluded',
      severity: 'info',
      message: `${hist.nExcludedNonPositive.toLocaleString('en-US')} event${hist.nExcludedNonPositive === 1 ? '' : 's'} with fluorescence <= 0 or non-finite excluded before log10 transform.`,
    });
  }
  if (hist.nExcludedBelowBg > 0 && bg !== null) {
    baseWarnings.push({
      code: 'below_background_excluded',
      severity: 'info',
      message: `${hist.nExcludedBelowBg.toLocaleString('en-US')} event${hist.nExcludedBelowBg === 1 ? '' : 's'} below background floor (log10 < ${bg.toFixed(2)}) excluded from dividing generations.`,
    });
  }

  if (hist.nInput === 0 || hist.nModeled === 0) {
    const msg =
      hist.nInput === 0
        ? 'Selected population is empty (0 events).'
        : 'No positive fluorescence events remain after filtering (all values <= 0 or below background floor).';
    baseWarnings.push({ code: 'empty_gate', severity: 'unreliable', message: msg });
    return failedResult(hist, widthMode, requestedG, msg, baseWarnings);
  }

  if (hist.nModeled < 500) {
    baseWarnings.push({
      code: 'few_events',
      severity: 'warning',
      message: `Low event count (${hist.nModeled} modelled events < 500); fitted generation counts may be noisy.`,
    });
  }

  if (hist.identicalValues) {
    baseWarnings.push({
      code: 'identical_values',
      severity: 'unreliable',
      message: 'All modelled events have identical fluorescence values; peak width cannot be uniquely identified.',
    });
  }

  // Initial guess from undivided control or Gaussian-smoothed histogram (Section 3)
  const hasValidControl = !!options.control && options.control.nValid > 0 && Number.isFinite(options.control.mu);
  let initSource: 'control' | 'auto' = 'auto';
  let muInit: number;
  let sigmaInit: number;

  if (hasValidControl) {
    initSource = 'control';
    muInit = options.control!.mu;
    sigmaInit = Number.isFinite(options.control!.sigma) && options.control!.sigma > 0
      ? clamp(options.control!.sigma, SIGMA0_MIN, SIGMA0_MAX)
      : 0.06;
  } else {
    const est = estimateInitialPeak(hist, 2);
    muInit = est.muInit;
    sigmaInit = est.sigmaInit;
    if (options.lockGen0) {
      baseWarnings.push({
        code: 'lock_gen0_without_control',
        severity: 'warning',
        message: 'Lock generation 0 was requested without an undivided control; using free generation 0 fit instead.',
      });
    }
  }

  // Dynamic range constraint from optional background floor x_bg (Section 3):
  // Require mu_{G-1} = mu_0 - (G-1)*d >= x_bg + sigma_0
  let maxAllowedG = MAX_GENERATIONS;
  if (bg !== null) {
    const spanAboveBg = muInit - (bg + sigmaInit);
    maxAllowedG = spanAboveBg >= 0 ? Math.floor(spanAboveBg / LOG10_2) + 1 : 1;
    maxAllowedG = Math.max(1, Math.min(MAX_GENERATIONS, maxAllowedG));
  }

  const targetUpperG = autoG ? maxG : requestedG;
  if (bg !== null && targetUpperG > maxAllowedG) {
    baseWarnings.push({
      code: 'dynamic_range_limited',
      severity: 'warning',
      message: `Requested up to ${targetUpperG} generations, but dynamic range above background floor (${bg.toFixed(2)}) supports at most ${maxAllowedG} generation${maxAllowedG === 1 ? '' : 's'} (mu_{G-1} >= x_bg + sigma_0).`,
    });
  }

  const lockGen0 = Boolean(options.lockGen0 && hasValidControl);
  const controlArg = hasValidControl ? { mu: muInit, sigma: sigmaInit } : null;

  if (!autoG) {
    const effG = Math.max(1, Math.min(requestedG, maxAllowedG));
    const res = fitSingleG(hist, {
      generations: effG,
      widthMode,
      lockGen0,
      control: controlArg,
      backgroundFloor: bg,
      muInit,
      sigmaInit,
      initSource,
      baseWarnings,
    });
    if (hist.identicalValues) res.unreliable = true;
    return res;
  }

  // Auto-G model selection: fit G = 3..Gmax and choose minimum BIC = 2*NLL + k*ln(B) (Section 4)
  const gMaxEff = Math.min(maxG, maxAllowedG);
  const gMinEff = Math.min(MIN_GENERATIONS, gMaxEff);
  const bicTable: BicModelEntry[] = [];
  let bestFit: ProlifFitResult | null = null;

  for (let g = gMinEff; g <= gMaxEff; g++) {
    const candidate = fitSingleG(hist, {
      generations: g,
      widthMode,
      lockGen0,
      control: controlArg,
      backgroundFloor: bg,
      muInit,
      sigmaInit,
      initSource,
      baseWarnings,
    });
    if (hist.identicalValues) candidate.unreliable = true;
    bicTable.push({
      generations: g,
      paramCount: candidate.paramCount,
      nll: candidate.nll,
      bic: candidate.bic,
      chi2Red: candidate.chi2Red,
      r2: candidate.r2,
      unreliable: candidate.unreliable,
    });
    if (!bestFit || candidate.bic < bestFit.bic) {
      bestFit = candidate;
    }
  }

  const chosen = bestFit!;
  chosen.bicTable = bicTable;
  return chosen;
}

// ---------------------------------------------------------------------------
// Seeded PRNG & Poisson sampler for parametric bootstrap (Section 6)
// ---------------------------------------------------------------------------

/** Deterministic Mulberry32 PRNG (seeded, zero external deps). */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Log-gamma function (Lanczos approximation) for PTRS Poisson sampling. */
function logGamma(z: number): number {
  const c = [
    76.18009172947146,
    -86.50532032941677,
    24.01409824083091,
    -1.231739572450155,
    0.1208650973866179e-2,
    -0.5395239384953e-5,
  ];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/**
 * Sample from Poisson(lambda):
 * - Exact Knuth multiplication method for lambda < 30.
 * - Hörmann (1993) transformed rejection algorithm (PTRS) for lambda >= 30.
 */
export function samplePoisson(lambda: number, rng: () => number): number {
  if (!(lambda > 0)) return 0;
  if (lambda < 30) {
    const L = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= rng();
    } while (p > L);
    return k - 1;
  }

  // Hörmann (1993) PTRS
  const smu = Math.sqrt(lambda);
  const b = 0.931 + 2.53 * smu;
  const a = -0.059 + 0.02483 * b;
  const invAlpha = 1.1239 + 1.1328 / (b - 3.4);
  const vr = 0.9277 - 3.6224 / (b - 2);
  const logLambda = Math.log(lambda);

  for (;;) {
    const u = rng() - 0.5;
    const v = rng();
    const us = 0.5 - Math.abs(u);
    const k = Math.floor(((2 * a) / us + b) * u + lambda + 0.43);
    if (k < 0) continue;
    if (us >= 0.07 && v <= vr) return k;
    if (us < 0.013 && v > us) continue;
    if (Math.log((v * invAlpha) / (a / (us * us) + b)) <= -lambda + k * logLambda - logGamma(k + 1)) {
      return k;
    }
  }
}

export interface BootstrapInput {
  edges: Float64Array;
  expected: Float64Array;
  generations: number;
  widthMode: WidthMode;
  gen0Locked: boolean;
  mu0: number;
  sigma0: number;
  s: number;
  muInit: number;
  sigmaInit: number;
  initSource: 'control' | 'auto';
  replicates?: number;
  seed?: number;
}

/**
 * Parametric bootstrap (Section 6):
 * Simulate count vectors c_b* ~ Poisson(m_b), refit each replicate warm-started at the
 * fitted parameters, and report 2.5th / 97.5th percentiles of DI, % Divided, and PI.
 * Pure TypeScript so it can run inside a Web Worker or on the main thread.
 */
export function runParametricBootstrap(
  input: BootstrapInput,
  onProgress?: (completed: number, total: number) => void,
): ProlifBootstrapCI {
  const replicates = Math.max(10, Math.round(input.replicates ?? 200));
  const rng = createSeededRng(input.seed ?? 0x5f3759df);
  const B = input.expected.length;

  const dis: number[] = [];
  const pctDivs: number[] = [];
  const pis: number[] = [];

  const simCounts = new Float64Array(B);
  const controlArg = input.initSource === 'control' ? { mu: input.muInit, sigma: input.sigmaInit } : null;

  for (let rep = 0; rep < replicates; rep++) {
    let nModeled = 0;
    for (let b = 0; b < B; b++) {
      const c = samplePoisson(input.expected[b], rng);
      simCounts[b] = c;
      nModeled += c;
    }
    if (nModeled > 0) {
      const simHist: ProlifHistogram = {
        edges: input.edges,
        counts: simCounts,
        binCount: B,
        nModeled,
        nInput: nModeled,
        nExcludedNonPositive: 0,
        nExcludedBelowBg: 0,
        minX: input.edges[0],
        maxX: input.edges[B],
        identicalValues: false,
      };
      const fit = fitSingleG(simHist, {
        generations: input.generations,
        widthMode: input.widthMode,
        lockGen0: input.gen0Locked,
        control: controlArg,
        muInit: input.muInit,
        sigmaInit: input.sigmaInit,
        initSource: input.initSource,
        warmStart: { mu0: input.mu0, sigma0: input.sigma0, s: input.s },
      });
      if (Number.isFinite(fit.indices.divisionIndex)) dis.push(fit.indices.divisionIndex);
      if (Number.isFinite(fit.indices.percentDivided)) pctDivs.push(fit.indices.percentDivided);
      if (Number.isFinite(fit.indices.proliferationIndex)) pis.push(fit.indices.proliferationIndex);
    }
    if (onProgress && ((rep + 1) % 10 === 0 || rep === replicates - 1)) {
      onProgress(rep + 1, replicates);
    }
  }

  const intervalOf = (vals: number[]): { low: number; high: number } => {
    if (!vals.length) return { low: NaN, high: NaN };
    const arr = Float64Array.from(vals);
    arr.sort();
    return {
      low: sortedQuantile(arr, 0.025),
      high: sortedQuantile(arr, 0.975),
    };
  };

  return {
    replicates,
    successful: dis.length,
    divisionIndex: intervalOf(dis),
    percentDivided: intervalOf(pctDivs),
    proliferationIndex: intervalOf(pis),
  };
}
