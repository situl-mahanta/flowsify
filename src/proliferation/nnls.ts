// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Lawson-Hanson active-set Weighted Non-Negative Least Squares (NNLS).
// Reference: C. L. Lawson and R. J. Hanson, "Solving Least Squares Problems",
// Prentice-Hall (1974), Chapter 23, Algorithm NNLS.
// Pure TypeScript, zero external dependencies, no React/zustand imports.

export interface NnlsResult {
  /** Non-negative solution vector x >= 0 (length nCols). */
  x: Float64Array;
  /** Weighted residual sum of squares ||W^(1/2) (M x - y)||_2^2. */
  residualNormSq: number;
  /** Number of outer active-set iterations executed. */
  iterations: number;
}

/**
 * Solve the small dense unconstrained least-squares subproblem min_z ||A z - b||_2
 * using Householder QR factorization.
 *
 * `A` is column-major with `m` rows and `k` columns (m >= k >= 1), mutated in-place.
 * `b` has length `m`, mutated in-place.
 * Returns solution vector `z` of length `k`.
 */
function solveQrLeastSquares(A: Float64Array, b: Float64Array, m: number, k: number): Float64Array {
  const diag = new Float64Array(k);

  for (let j = 0; j < k; j++) {
    const colOff = j * m;
    // Compute 2-norm of column j from row j..m-1 with scaling to avoid overflow/underflow
    let scale = 0;
    for (let i = j; i < m; i++) {
      const a = Math.abs(A[colOff + i]);
      if (a > scale) scale = a;
    }
    if (scale === 0) {
      diag[j] = 0;
      continue;
    }
    let sumSq = 0;
    for (let i = j; i < m; i++) {
      const s = A[colOff + i] / scale;
      sumSq += s * s;
    }
    let norm = scale * Math.sqrt(sumSq);
    const ajj = A[colOff + j];
    if (ajj > 0) norm = -norm;
    diag[j] = norm;

    const v0 = ajj - norm;
    A[colOff + j] = v0;
    // beta = 2 / ||v||^2 = -1 / (norm * v0)
    const invBetaDenom = norm * v0;
    if (invBetaDenom === 0) continue;

    // Apply Householder reflection to remaining columns l = j+1..k-1
    for (let l = j + 1; l < k; l++) {
      const lOff = l * m;
      let dot = 0;
      for (let i = j; i < m; i++) dot += A[colOff + i] * A[lOff + i];
      const factor = dot / invBetaDenom; // -beta * dot = dot / (norm * v0)
      for (let i = j; i < m; i++) A[lOff + i] += factor * A[colOff + i];
    }

    // Apply Householder reflection to right-hand side b
    let dotB = 0;
    for (let i = j; i < m; i++) dotB += A[colOff + i] * b[i];
    const factorB = dotB / invBetaDenom;
    for (let i = j; i < m; i++) b[i] += factorB * A[colOff + i];
  }

  // Back-substitution on upper-triangular R (diagonal stored in `diag`)
  const z = new Float64Array(k);
  let maxDiag = 0;
  for (let j = 0; j < k; j++) {
    const d = Math.abs(diag[j]);
    if (d > maxDiag) maxDiag = d;
  }
  const rankTol = maxDiag * 1e-13;

  for (let j = k - 1; j >= 0; j--) {
    if (Math.abs(diag[j]) <= rankTol) {
      z[j] = 0;
      continue;
    }
    let s = b[j];
    for (let l = j + 1; l < k; l++) s -= A[l * m + j] * z[l];
    z[j] = s / diag[j];
  }
  return z;
}

/**
 * Weighted Non-Negative Least Squares (Section 3b):
 *   minimise sum_b w_b * (y_b - sum_i M[b, i] * x_i)^2   subject to x_i >= 0.
 *
 * `M` is a row-major B x G matrix (length B * G).
 * `y` is the observed count vector (length B).
 * `weights` is optional non-negative weights w_b (length B); if omitted, w_b = 1.
 */
export function weightedNnls(
  M: ArrayLike<number>,
  nRows: number,
  nCols: number,
  y: ArrayLike<number>,
  weights?: ArrayLike<number>,
): NnlsResult {
  const x = new Float64Array(nCols);
  if (nRows <= 0 || nCols <= 0) return { x, residualNormSq: 0, iterations: 0 };

  // Build weighted column-major matrix A (nRows x nCols) and weighted RHS b (nRows)
  const A = new Float64Array(nRows * nCols);
  const b = new Float64Array(nRows);
  let aFrobSq = 0;
  let bNormSq = 0;

  for (let r = 0; r < nRows; r++) {
    const sw = weights ? Math.sqrt(Math.max(0, weights[r])) : 1;
    const br = sw * y[r];
    b[r] = br;
    bNormSq += br * br;
    const rowOff = r * nCols;
    for (let c = 0; c < nCols; c++) {
      const v = sw * M[rowOff + c];
      A[c * nRows + r] = v;
      aFrobSq += v * v;
    }
  }

  if (bNormSq === 0 || aFrobSq === 0) {
    return { x, residualNormSq: bNormSq, iterations: 0 };
  }

  // Passive set flags: true => free positive variable (in P), false => clamped to 0 (in Z)
  const passive = new Uint8Array(nCols);
  const residual = new Float64Array(nRows);
  const grad = new Float64Array(nCols);
  const tol = 1e-12 * Math.sqrt(aFrobSq) * Math.sqrt(bNormSq);
  const maxOuter = Math.max(20, 6 * nCols);
  const maxInner = Math.max(20, 6 * nCols);

  // Reusable scratch buffers for Householder QR subproblems
  const subA = new Float64Array(nRows * nCols);
  const subB = new Float64Array(nRows);
  const pCols = new Int32Array(nCols);

  let iterations = 0;

  while (iterations < maxOuter) {
    // residual = b - A * x
    for (let r = 0; r < nRows; r++) residual[r] = b[r];
    for (let c = 0; c < nCols; c++) {
      const xc = x[c];
      if (xc === 0) continue;
      const colOff = c * nRows;
      for (let r = 0; r < nRows; r++) residual[r] -= A[colOff + r] * xc;
    }

    // Dual vector w = A^T * (b - A * x); find max w_j for j in Z
    let bestCol = -1;
    let bestGrad = tol;
    for (let c = 0; c < nCols; c++) {
      if (passive[c]) continue;
      const colOff = c * nRows;
      let g = 0;
      for (let r = 0; r < nRows; r++) g += A[colOff + r] * residual[r];
      grad[c] = g;
      if (g > bestGrad) {
        bestGrad = g;
        bestCol = c;
      }
    }

    // KKT optimality reached: no variable in Z can improve the objective
    if (bestCol < 0) break;

    passive[bestCol] = 1;
    iterations++;

    // Inner loop: solve unconstrained LS on passive set and project back if needed
    for (let inner = 0; inner < maxInner; inner++) {
      let k = 0;
      for (let c = 0; c < nCols; c++) {
        if (passive[c]) pCols[k++] = c;
      }
      if (k === 0) break;

      // Copy columns of passive set into subA and b into subB
      for (let j = 0; j < k; j++) {
        const srcOff = pCols[j] * nRows;
        const dstOff = j * nRows;
        for (let r = 0; r < nRows; r++) subA[dstOff + r] = A[srcOff + r];
      }
      for (let r = 0; r < nRows; r++) subB[r] = b[r];

      const zP = solveQrLeastSquares(subA, subB, nRows, k);

      // Check if all passive-set entries are strictly positive
      let minVal = Infinity;
      for (let j = 0; j < k; j++) {
        if (zP[j] < minVal) minVal = zP[j];
      }

      if (minVal > 0) {
        x.fill(0);
        for (let j = 0; j < k; j++) x[pCols[j]] = zP[j];
        break;
      }

      // Compute maximum feasible step alpha in [0, 1] towards zP
      let alpha = 1;
      for (let j = 0; j < k; j++) {
        const zj = zP[j];
        if (zj <= 0) {
          const xj = x[pCols[j]];
          const denom = xj - zj;
          if (denom > 0) {
            const ratio = xj / denom;
            if (ratio < alpha) alpha = ratio;
          } else {
            alpha = 0;
          }
        }
      }

      // Update x <- x + alpha * (z - x) and move variables hitting 0 back to active set Z
      let movedAny = false;
      for (let j = 0; j < k; j++) {
        const c = pCols[j];
        const nextVal = x[c] + alpha * (zP[j] - x[c]);
        if (nextVal <= 1e-14 || zP[j] <= 0 && Math.abs(nextVal) <= 1e-12) {
          x[c] = 0;
          passive[c] = 0;
          movedAny = true;
        } else {
          x[c] = nextVal;
        }
      }

      // Guard against numerical stagnation when alpha === 0 and no variable crossed zero
      if (!movedAny) {
        let worstIdx = -1;
        let worstVal = Infinity;
        for (let j = 0; j < k; j++) {
          if (zP[j] < worstVal) {
            worstVal = zP[j];
            worstIdx = pCols[j];
          }
        }
        if (worstIdx >= 0) {
          x[worstIdx] = 0;
          passive[worstIdx] = 0;
        } else {
          break;
        }
      }
    }
  }

  // Final weighted residual sum of squares ||b - A x||_2^2
  let rss = 0;
  for (let r = 0; r < nRows; r++) {
    let pred = 0;
    for (let c = 0; c < nCols; c++) {
      const xc = x[c];
      if (xc !== 0) pred += A[c * nRows + r] * xc;
    }
    const diff = b[r] - pred;
    rss += diff * diff;
  }

  return { x, residualNormSq: rss, iterations };
}
