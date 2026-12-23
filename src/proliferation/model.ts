// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Dye-dilution proliferation forward model, Cody erf/Phi, and data preparation.
// Pure TypeScript, side-effect-free, no React/zustand imports.

import type { ProlifHistogram, UndividedControlStats, WidthMode } from './types';

/** Dye halving step in log10 fluorescence space: d = log10(2) ≈ 0.30103 (Section 2). */
export const LOG10_2 = Math.LN2 / Math.LN10;

const INV_SQRT2 = Math.SQRT1_2;
const INV_SQRT_PI = 1 / Math.sqrt(Math.PI);

// ---------------------------------------------------------------------------
// High-accuracy error function erf(x) and complementary error function erfc(x)
// W. J. Cody, "Rational Chebyshev Approximations for the Error Function",
// Mathematics of Computation, Vol. 23, No. 107 (1969), pp. 631–638.
// Relative accuracy < 1e-15 across IEEE-754 double precision.
// ---------------------------------------------------------------------------

const ERF_A = [
  3.1611237438705656,
  113.864154151050156,
  377.485237685302021,
  3209.37758913846947,
  0.185777706184603153,
];
const ERF_B = [
  23.6012909523441209,
  244.024637934444173,
  1282.61652607737228,
  2844.23683343917062,
];

const ERFC_C = [
  0.564188496988670089,
  8.88314979438837594,
  66.1191906371416295,
  298.635138197400131,
  881.95222124176909,
  1712.04761263407058,
  2051.07837782607147,
  1230.33935479799725,
  2.15311535474403846e-8,
];
const ERFC_D = [
  15.7449261107098347,
  117.693950891312499,
  537.181101862009858,
  1621.38957456669019,
  3290.79923573345963,
  4362.61909014324716,
  3439.36767414372164,
  1230.33935480374942,
];

const ERFC_P = [
  0.305326634961232344,
  0.360344899949804439,
  0.125781726111229246,
  0.0160837851487422766,
  6.58749161529837803e-4,
  0.0163153871373020978,
];
const ERFC_Q = [
  2.56852019228982242,
  1.87295284992346047,
  0.527905102951428412,
  0.0605183413124413191,
  0.00233520497626869185,
];

/**
 * Evaluate erf(x) (mode = 0) or erfc(x) (mode = 1) using W. J. Cody's algorithm.
 */
function codyErfCore(x: number, mode: 0 | 1): number {
  if (!Number.isFinite(x)) {
    if (Number.isNaN(x)) return NaN;
    if (mode === 0) return x > 0 ? 1 : -1;
    return x > 0 ? 0 : 2;
  }
  const y = Math.abs(x);

  // Region 1: |x| <= 0.46875
  if (y <= 0.46875) {
    const ysq = y > 1.11e-16 ? y * y : 0;
    let xnum = ERF_A[4] * ysq;
    let xden = ysq;
    for (let i = 0; i < 3; i++) {
      xnum = (xnum + ERF_A[i]) * ysq;
      xden = (xden + ERF_B[i]) * ysq;
    }
    const res = (x * (xnum + ERF_A[3])) / (xden + ERF_B[3]);
    return mode === 0 ? res : 1 - res;
  }

  // Region 2: 0.46875 < |x| <= 4.0
  let res: number;
  if (y <= 4.0) {
    let xnum = ERFC_C[8] * y;
    let xden = y;
    for (let i = 0; i < 7; i++) {
      xnum = (xnum + ERFC_C[i]) * y;
      xden = (xden + ERFC_D[i]) * y;
    }
    res = (xnum + ERFC_C[7]) / (xden + ERFC_D[7]);
    // Split y to preserve exponent accuracy (Cody's exact trick)
    const ysq = Math.trunc(y * 16) / 16;
    const del = (y - ysq) * (y + ysq);
    res = Math.exp(-ysq * ysq) * Math.exp(-del) * res;
  } else {
    // Region 3: |x| > 4.0
    if (y >= 26.543) {
      res = 0;
    } else {
      const ysq = 1 / (y * y);
      let xnum = ERFC_P[5] * ysq;
      let xden = ysq;
      for (let i = 0; i < 4; i++) {
        xnum = (xnum + ERFC_P[i]) * ysq;
        xden = (xden + ERFC_Q[i]) * ysq;
      }
      res = (ysq * (xnum + ERFC_P[4])) / (xden + ERFC_Q[4]);
      res = (INV_SQRT_PI - res) / y;
      const ysq16 = Math.trunc(y * 16) / 16;
      const del = (y - ysq16) * (y + ysq16);
      res = Math.exp(-ysq16 * ysq16) * Math.exp(-del) * res;
    }
  }

  if (mode === 0) {
    // erf(x)
    const val = 0.5 - res + 0.5;
    return x < 0 ? -val : val;
  }
  // erfc(x)
  return x < 0 ? 2 - res : res;
}

/** High-accuracy error function erf(x) (W. J. Cody, relative error < 1e-15). */
export function erf(x: number): number {
  return codyErfCore(x, 0);
}

/** High-accuracy complementary error function erfc(x) (W. J. Cody). */
export function erfc(x: number): number {
  return codyErfCore(x, 1);
}

/**
 * Standard normal cumulative distribution function Phi(z) (Section 2).
 * Uses erfc(-z / sqrt(2)) / 2 to avoid cancellation in the lower tail.
 */
export function normalCdf(z: number): number {
  return 0.5 * erfc(-z * INV_SQRT2);
}

/**
 * Exact probability mass of N(mu, sigma^2) integrated over bin [eLow, eHigh] (Section 2):
 *   Phi((eHigh - mu) / sigma) - Phi((eLow - mu) / sigma)
 *
 * Uses tail-aware differences of erfc / erf to prevent catastrophic cancellation
 * far from the peak centre.
 */
export function gaussianBinIntegral(eLow: number, eHigh: number, mu: number, sigma: number): number {
  if (!(sigma > 0) || !(eHigh > eLow)) return 0;
  const invSig = 1 / sigma;
  const z1 = (eLow - mu) * invSig;
  const z2 = (eHigh - mu) * invSig;
  let prob: number;
  if (z1 >= 0) {
    prob = 0.5 * (erfc(z1 * INV_SQRT2) - erfc(z2 * INV_SQRT2));
  } else if (z2 <= 0) {
    prob = 0.5 * (erfc(-z2 * INV_SQRT2) - erfc(-z1 * INV_SQRT2));
  } else {
    prob = 0.5 * (erf(z2 * INV_SQRT2) - erf(z1 * INV_SQRT2));
  }
  return prob > 0 ? prob : 0;
}

// ---------------------------------------------------------------------------
// Generation peak geometry & forward model (Section 2)
// ---------------------------------------------------------------------------

/** Peak centre for generation i: mu_i = mu_0 - i * log10(2) (Section 2). */
export function peakCenter(mu0: number, generation: number): number {
  return mu0 - generation * LOG10_2;
}

/**
 * Peak standard deviation for generation i (Section 2):
 *   "common":  sigma_i = sigma_0
 *   "growing": sigma_i = sqrt(sigma_0^2 + i * s^2)
 */
export function peakSigma(sigma0: number, s: number, generation: number, widthMode: WidthMode): number {
  if (widthMode === 'growing' && generation > 0 && s > 0) {
    return Math.sqrt(sigma0 * sigma0 + generation * s * s);
  }
  return sigma0;
}

/**
 * Build the B x G design matrix M (row-major, length B * G) where:
 *   M[b, i] = Phi((e_{b+1} - mu_i) / sigma_i) - Phi((e_b - mu_i) / sigma_i)  (Section 2, 3a)
 */
export function buildDesignMatrix(
  edges: ArrayLike<number>,
  binCount: number,
  mu0: number,
  sigma0: number,
  s: number,
  generations: number,
  widthMode: WidthMode,
  out?: Float64Array,
): Float64Array {
  const M = out && out.length === binCount * generations ? out : new Float64Array(binCount * generations);
  const mus = new Float64Array(generations);
  const sigmas = new Float64Array(generations);
  for (let i = 0; i < generations; i++) {
    mus[i] = peakCenter(mu0, i);
    sigmas[i] = peakSigma(sigma0, s, i, widthMode);
  }
  for (let b = 0; b < binCount; b++) {
    const e0 = edges[b];
    const e1 = edges[b + 1];
    const rowOff = b * generations;
    for (let i = 0; i < generations; i++) {
      M[rowOff + i] = gaussianBinIntegral(e0, e1, mus[i], sigmas[i]);
    }
  }
  return M;
}

/**
 * Compute total expected counts m_b = sum_i M[b, i] * A_i (Section 2).
 */
export function computeExpectedCounts(
  M: ArrayLike<number>,
  binCount: number,
  generations: number,
  areas: ArrayLike<number>,
  out?: Float64Array,
): Float64Array {
  const m = out && out.length === binCount ? out : new Float64Array(binCount);
  for (let b = 0; b < binCount; b++) {
    const rowOff = b * generations;
    let sum = 0;
    for (let i = 0; i < generations; i++) {
      sum += M[rowOff + i] * areas[i];
    }
    m[b] = sum;
  }
  return m;
}

/**
 * Compute per-generation expected bin count curves for plotting (Section 7).
 */
export function computeGenerationCurves(
  M: ArrayLike<number>,
  binCount: number,
  generations: number,
  areas: ArrayLike<number>,
): Float64Array[] {
  const curves: Float64Array[] = [];
  for (let i = 0; i < generations; i++) {
    const curve = new Float64Array(binCount);
    const ai = areas[i];
    for (let b = 0; b < binCount; b++) {
      curve[b] = M[b * generations + i] * ai;
    }
    curves.push(curve);
  }
  return curves;
}

/**
 * Poisson negative log-likelihood (up to additive constant independent of model, Section 3d):
 *   NLL = sum_b ( m_b - c_b * ln(m_b) ), with m_b floored at 1e-9.
 */
export function poissonNll(counts: ArrayLike<number>, expected: ArrayLike<number>, binCount: number): number {
  let nll = 0;
  for (let b = 0; b < binCount; b++) {
    const mb = expected[b] > 1e-9 ? expected[b] : 1e-9;
    nll += mb - counts[b] * Math.log(mb);
  }
  return nll;
}

/**
 * Goodness-of-fit diagnostics (Section 4):
 * - Pearson chi2_red = sum_b (c_b - m_b)^2 / max(m_b, 1) / (B - k)
 * - R^2 across histogram bins
 * - Standardized Pearson residuals r_b = (c_b - m_b) / sqrt(max(m_b, 1))
 * - BIC = 2 * NLL + k * ln(B)
 */
export function computeGoodnessOfFit(
  counts: ArrayLike<number>,
  expected: ArrayLike<number>,
  binCount: number,
  paramCount: number,
): {
  chi2Red: number;
  r2: number;
  nll: number;
  bic: number;
  residuals: Float64Array;
} {
  const residuals = new Float64Array(binCount);
  let chi2 = 0;
  let sse = 0;
  let meanC = 0;
  for (let b = 0; b < binCount; b++) meanC += counts[b];
  meanC = binCount > 0 ? meanC / binCount : 0;

  let sst = 0;
  for (let b = 0; b < binCount; b++) {
    const c = counts[b];
    const m = expected[b];
    const diff = c - m;
    const denom = m > 1 ? m : 1;
    chi2 += (diff * diff) / denom;
    residuals[b] = diff / Math.sqrt(denom);
    sse += diff * diff;
    const dc = c - meanC;
    sst += dc * dc;
  }

  const dof = Math.max(1, binCount - paramCount);
  const chi2Red = chi2 / dof;
  const r2 = sst > 0 ? 1 - sse / sst : sse === 0 ? 1 : 0;
  const nll = poissonNll(counts, expected, binCount);
  const bic = 2 * nll + paramCount * Math.log(Math.max(1, binCount));
  return { chi2Red, r2, nll, bic, residuals };
}

// ---------------------------------------------------------------------------
// Data preparation & control statistics (Sections 1 & 3)
// ---------------------------------------------------------------------------

/** Linear-interpolated quantile on an ascending sorted array. */
export function sortedQuantile(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const t = pos - lo;
  return sorted[lo] * (1 - t) + sorted[hi] * t;
}

/**
 * Compute median and 1.4826 * MAD in log10 space from linear fluorescence values
 * of an undivided control population (Section 3).
 */
export function computeControlStats(linearValues: ArrayLike<number>): UndividedControlStats {
  const nIn = linearValues.length;
  const tmp = new Float64Array(nIn);
  let k = 0;
  for (let i = 0; i < nIn; i++) {
    const v = linearValues[i];
    if (Number.isFinite(v) && v > 0) {
      tmp[k++] = Math.log10(v);
    }
  }
  const nExcludedNonPositive = nIn - k;
  if (k === 0) {
    return { mu: NaN, sigma: NaN, nValid: 0, nExcludedNonPositive };
  }
  const x = tmp.subarray(0, k);
  x.sort();
  const mu = sortedQuantile(x, 0.5);
  const absDev = new Float64Array(k);
  for (let i = 0; i < k; i++) absDev[i] = Math.abs(x[i] - mu);
  absDev.sort();
  const mad = sortedQuantile(absDev, 0.5);
  return {
    mu,
    sigma: 1.4826 * mad,
    nValid: k,
    nExcludedNonPositive,
  };
}

/**
 * Prepare log10-transformed histogram on a fixed grid (Section 1):
 * - Keep v_k > 0 and finite; compute x_k = log10(v_k).
 * - Optionally exclude events below backgroundFloor x_bg (Section 3).
 * - Grid spans [q0.001 - 0.15, q0.999 + 0.15] with B bins (default 256).
 */
export function prepareHistogram(
  linearValues: ArrayLike<number>,
  opts: { bins?: number; backgroundFloor?: number | null } = {},
): ProlifHistogram {
  const B = Math.max(16, Math.min(1024, Math.round(opts.bins ?? 256)));
  const bg = opts.backgroundFloor != null && Number.isFinite(opts.backgroundFloor) ? opts.backgroundFloor : null;
  const nInput = linearValues.length;

  const logVals = new Float64Array(nInput);
  let kPos = 0;
  let nExcludedBelowBg = 0;

  for (let i = 0; i < nInput; i++) {
    const v = linearValues[i];
    if (Number.isFinite(v) && v > 0) {
      const lx = Math.log10(v);
      if (bg !== null && lx < bg) {
        nExcludedBelowBg++;
      } else {
        logVals[kPos++] = lx;
      }
    }
  }
  const nExcludedNonPositive = nInput - kPos - nExcludedBelowBg;

  const edges = new Float64Array(B + 1);
  const counts = new Float64Array(B);

  if (kPos === 0) {
    for (let b = 0; b <= B; b++) edges[b] = b / B;
    return {
      edges,
      counts,
      binCount: B,
      nModeled: 0,
      nInput,
      nExcludedNonPositive,
      nExcludedBelowBg,
      minX: 0,
      maxX: 1,
      identicalValues: false,
    };
  }

  const valid = logVals.subarray(0, kPos);
  valid.sort();
  const pLow = sortedQuantile(valid, 0.001);
  const pHigh = sortedQuantile(valid, 0.999);
  const identicalValues = pHigh - pLow < 1e-12;

  const minX = pLow - 0.15;
  const maxX = pHigh + 0.15;
  const span = maxX - minX;
  const dx = span / B;

  for (let b = 0; b <= B; b++) {
    edges[b] = b === B ? maxX : minX + b * dx;
  }

  let nModeled = 0;
  const invDx = B / span;
  for (let i = 0; i < kPos; i++) {
    const x = valid[i];
    if (x < minX || x > maxX) continue;
    let b = Math.floor((x - minX) * invDx);
    if (b >= B) b = B - 1;
    if (b < 0) b = 0;
    counts[b] += 1;
    nModeled++;
  }

  return {
    edges,
    counts,
    binCount: B,
    nModeled,
    nInput,
    nExcludedNonPositive,
    nExcludedBelowBg,
    minX,
    maxX,
    identicalValues,
  };
}
