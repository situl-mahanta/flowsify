// SPDX-License-Identifier: AGPL-3.0-only
// Principal Component Analysis (PCA): streaming covariance C = X^T X / (n-1) with symmetric Jacobi
// eigendecomposition (p <= 128) and randomized SVD fallback (p > 128).
// Memory-efficient: avoids allocating an n x p matrix for streaming covariance (1M x 30 in < 2 s).
import { transformColumn } from './prep';
import { createRng } from './rng';
import {
  checkHighDimAbort,
  HIGHDIM_ENGINE_VERSION,
  type DerivedResult,
  type HighDimAlgorithm,
  type HighDimInput,
  type PcaSummary,
  type ProgressCallback,
} from './types';

export interface PcaParams extends Record<string, unknown> {
  /** Number of principal components to compute (1..p, default min(10, p)). */
  nComponents: number;
  /** Output channel prefix (default 'PC' -> PC1, PC2, ...). */
  prefix: string;
  /** Deterministic seed (used by randomized SVD when p > 128). */
  seed: number;
}

export const DEFAULT_PCA_PARAMS: PcaParams = {
  nComponents: 10,
  prefix: 'PC',
  seed: 42,
};

/**
 * Symmetric Jacobi eigendecomposition for a p × p symmetric matrix A (row-major Float64Array).
 * Returns eigenvalues sorted descending and orthonormal eigenvectors V (columns: V[row * p + col]).
 * Deterministic sign convention: the entry of largest magnitude in each eigenvector is positive.
 */
export function jacobiEigenSymmetric(
  AInput: Float64Array,
  p: number,
  maxSweeps = 100,
): { eigenvalues: Float64Array; eigenvectors: Float64Array } {
  const A = new Float64Array(AInput);
  const V = new Float64Array(p * p);
  for (let i = 0; i < p; i++) V[i * p + i] = 1;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let offNorm = 0;
    for (let i = 0; i < p; i++) {
      for (let j = i + 1; j < p; j++) {
        const v = A[i * p + j];
        offNorm += v * v;
      }
    }
    if (offNorm <= 1e-24) break;
    const thresh = sweep < 3 ? (0.2 * Math.sqrt(offNorm)) / (p * p) : 0;

    for (let i = 0; i < p - 1; i++) {
      for (let j = i + 1; j < p; j++) {
        const aij = A[i * p + j];
        if (Math.abs(aij) <= thresh || Math.abs(aij) <= 1e-15) continue;
        const aii = A[i * p + i];
        const ajj = A[j * p + j];
        const tau = (ajj - aii) / (2 * aij);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[i * p + i] = aii - t * aij;
        A[j * p + j] = ajj + t * aij;
        A[i * p + j] = 0;
        A[j * p + i] = 0;

        for (let k = 0; k < p; k++) {
          if (k === i || k === j) continue;
          const aki = A[k * p + i];
          const akj = A[k * p + j];
          const nki = c * aki - s * akj;
          const nkj = s * aki + c * akj;
          A[k * p + i] = nki;
          A[i * p + k] = nki;
          A[k * p + j] = nkj;
          A[j * p + k] = nkj;
        }

        for (let k = 0; k < p; k++) {
          const vki = V[k * p + i];
          const vkj = V[k * p + j];
          V[k * p + i] = c * vki - s * vkj;
          V[k * p + j] = s * vki + c * vkj;
        }
      }
    }
  }

  // Sort descending by eigenvalue
  const order = Array.from({ length: p }, (_, i) => i).sort((a, b) => A[b * p + b] - A[a * p + a]);
  const eigenvalues = new Float64Array(p);
  const eigenvectors = new Float64Array(p * p);

  for (let k = 0; k < p; k++) {
    const src = order[k];
    const lam = A[src * p + src];
    eigenvalues[k] = lam > 0 ? lam : 0;

    // Deterministic sign: largest-magnitude loading is positive
    let maxAbs = -1;
    let maxSign = 1;
    for (let r = 0; r < p; r++) {
      const val = V[r * p + src];
      const av = Math.abs(val);
      if (av > maxAbs + 1e-12) {
        maxAbs = av;
        maxSign = val < 0 ? -1 : 1;
      }
    }
    for (let r = 0; r < p; r++) {
      eigenvectors[r * p + k] = V[r * p + src] * maxSign;
    }
  }

  return { eigenvalues, eigenvectors };
}

/** Modified Gram-Schmidt QR orthonormalization of columns of a p × r matrix Q (row-major). */
function orthonormalizeCols(Q: Float64Array, p: number, r: number): void {
  for (let j = 0; j < r; j++) {
    // Two passes (re-orthogonalization) for numerical stability
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < j; i++) {
        let dot = 0;
        for (let row = 0; row < p; row++) dot += Q[row * r + i] * Q[row * r + j];
        for (let row = 0; row < p; row++) Q[row * r + j] -= dot * Q[row * r + i];
      }
    }
    let norm = 0;
    for (let row = 0; row < p; row++) {
      const v = Q[row * r + j];
      norm += v * v;
    }
    const inv = norm > 1e-15 ? 1 / Math.sqrt(norm) : 0;
    for (let row = 0; row < p; row++) Q[row * r + j] *= inv;
  }
}

/**
 * Randomized subspace iteration on symmetric covariance C (p × p) for high p (> 128).
 * Returns top `k` eigenvalues and eigenvectors (p × k, row-major).
 */
function randomizedSymmetricEigen(
  C: Float64Array,
  p: number,
  k: number,
  seed: number,
): { eigenvalues: Float64Array; eigenvectors: Float64Array } {
  const r = Math.min(p, k + 12);
  const rng = createRng(seed);
  let Q = new Float64Array(p * r);
  for (let i = 0; i < p * r; i++) Q[i] = rng.nextGaussian();
  orthonormalizeCols(Q, p, r);

  // 2 power iterations Y = C * Q
  const Y = new Float64Array(p * r);
  for (let it = 0; it < 2; it++) {
    Y.fill(0);
    for (let row = 0; row < p; row++) {
      const cOff = row * p;
      const yOff = row * r;
      for (let m = 0; m < p; m++) {
        const cm = C[cOff + m];
        const qOff = m * r;
        for (let col = 0; col < r; col++) Y[yOff + col] += cm * Q[qOff + col];
      }
    }
    orthonormalizeCols(Y, p, r);
    Q.set(Y);
  }

  // Small projected symmetric matrix B = Q^T C Q (r × r)
  const CQ = new Float64Array(p * r);
  for (let row = 0; row < p; row++) {
    const cOff = row * p;
    const oOff = row * r;
    for (let m = 0; m < p; m++) {
      const cm = C[cOff + m];
      const qOff = m * r;
      for (let col = 0; col < r; col++) CQ[oOff + col] += cm * Q[qOff + col];
    }
  }
  const B = new Float64Array(r * r);
  for (let a = 0; a < r; a++) {
    for (let b = a; b < r; b++) {
      let s = 0;
      for (let row = 0; row < p; row++) s += Q[row * r + a] * CQ[row * r + b];
      B[a * r + b] = s;
      B[b * r + a] = s;
    }
  }
  const small = jacobiEigenSymmetric(B, r);
  const eigenvalues = new Float64Array(k);
  const eigenvectors = new Float64Array(p * k);
  for (let c = 0; c < k; c++) {
    eigenvalues[c] = small.eigenvalues[c];
    let maxAbs = -1;
    let maxSign = 1;
    for (let row = 0; row < p; row++) {
      let val = 0;
      for (let m = 0; m < r; m++) val += Q[row * r + m] * small.eigenvectors[m * r + c];
      eigenvectors[row * k + c] = val;
      if (Math.abs(val) > maxAbs + 1e-12) {
        maxAbs = Math.abs(val);
        maxSign = val < 0 ? -1 : 1;
      }
    }
    if (maxSign < 0) {
      for (let row = 0; row < p; row++) eigenvectors[row * k + c] = -eigenvectors[row * k + c];
    }
  }
  return { eigenvalues, eigenvectors };
}

export const pcaAlgorithm: HighDimAlgorithm<PcaParams> = {
  id: 'pca',
  name: 'PCA',
  category: 'dimred',
  version: HIGHDIM_ENGINE_VERSION,
  description: 'Principal Component Analysis via covariance eigendecomposition (Jacobi / randomized SVD) with loadings, scree, and biplot.',
  defaultParams: DEFAULT_PCA_PARAMS,

  validate(params, ctx) {
    if (!Number.isFinite(params.nComponents) || params.nComponents < 1) return 'Number of components must be at least 1.';
    if (ctx?.nFeatures !== undefined && ctx.nFeatures < 2) return 'PCA requires at least 2 feature channels.';
    if (ctx?.nEvents !== undefined && ctx.nEvents < 2) return 'PCA requires at least 2 events.';
    return null;
  },

  run(input: HighDimInput, params: PcaParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    const t0 = performance.now();
    checkHighDimAbort(signal);

    const p = input.columns.length;
    const n = input.nEvents;
    if (p < 2) throw new Error('PCA requires at least 2 feature channels.');
    if (n < 2) throw new Error('PCA requires at least 2 events.');

    const nComp = Math.max(1, Math.min(Math.floor(params.nComponents), p));
    const prefix = (params.prefix || 'PC').trim() || 'PC';
    const warnings: string[] = [];
    if (p < 3) warnings.push('Fewer than 3 features selected.');
    if (p > 60) warnings.push(`${p} features selected (>60).`);

    // 1. Transform each column and compute mean / sd / min / max in a single pass
    progress({ pct: 10, stage: 'Transforming and standardising features' });
    const transformedCols: Float32Array[] = new Array(p);
    const shift = new Float64Array(p);
    const scale = new Float64Array(p);

    for (let j = 0; j < p; j++) {
      checkHighDimAbort(signal);
      const col = transformColumn(input.columns[j], input.channels[j] ?? `ch${j}`, input.transform);
      let sum = 0;
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = col[i];
        sum += v;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      const mu = sum / n;
      let sq = 0;
      for (let i = 0; i < n; i++) {
        const d = col[i] - mu;
        sq += d * d;
      }
      const sd = Math.sqrt(sq / (n - 1));

      if (input.scaling === 'zscore') {
        shift[j] = mu;
        scale[j] = sd > 1e-12 ? 1 / sd : 0;
        if (sd <= 1e-12) warnings.push(`Feature "${input.channels[j]}" has zero variance.`);
      } else if (input.scaling === 'minmax') {
        // Min-max then centre for PCA covariance
        const span = mx - mn;
        const invSpan = span > 1e-12 ? 1 / span : 0;
        const mmMean = (mu - mn) * invSpan;
        shift[j] = mn + mmMean * span;
        scale[j] = invSpan;
      } else {
        // PCA always centres features for covariance C = X^T X / (n - 1)
        shift[j] = mu;
        scale[j] = 1;
      }

      // Standardize in-place into col (Float32Array) so covariance + projection are pure tight loops
      const sh = shift[j];
      const sc = scale[j];
      for (let i = 0; i < n; i++) col[i] = (col[i] - sh) * sc;
      transformedCols[j] = col;
    }

    // 2. Blocked covariance C = X^T X / (n - 1) in Float64Array (4-way unrolled for cache/FPU throughput)
    progress({ pct: 35, stage: 'Computing covariance matrix' });
    const C = new Float64Array(p * p);
    const BLOCK = 2048;
    const invDenom = 1 / (n - 1);

    for (let start = 0; start < n; start += BLOCK) {
      checkHighDimAbort(signal);
      const end = Math.min(n, start + BLOCK);
      if ((start & 65535) === 0) {
        progress({ pct: 35 + Math.round((start / n) * 35), stage: 'Computing covariance matrix' });
      }
      for (let a = 0; a < p; a++) {
        const ca = transformedCols[a];
        const rowOff = a * p;
        let b = a;
        for (; b + 3 < p; b += 4) {
          const cb0 = transformedCols[b];
          const cb1 = transformedCols[b + 1];
          const cb2 = transformedCols[b + 2];
          const cb3 = transformedCols[b + 3];
          let s0 = 0;
          let s1 = 0;
          let s2 = 0;
          let s3 = 0;
          for (let i = start; i < end; i++) {
            const va = ca[i];
            s0 += va * cb0[i];
            s1 += va * cb1[i];
            s2 += va * cb2[i];
            s3 += va * cb3[i];
          }
          C[rowOff + b] += s0;
          C[rowOff + b + 1] += s1;
          C[rowOff + b + 2] += s2;
          C[rowOff + b + 3] += s3;
        }
        for (; b < p; b++) {
          const cb = transformedCols[b];
          let s = 0;
          for (let i = start; i < end; i++) s += ca[i] * cb[i];
          C[rowOff + b] += s;
        }
      }
    }

    let totalVariance = 0;
    for (let a = 0; a < p; a++) {
      for (let b = a; b < p; b++) {
        const v = C[a * p + b] * invDenom;
        C[a * p + b] = v;
        C[b * p + a] = v;
      }
      totalVariance += C[a * p + a];
    }

    // 3. Eigendecomposition (Jacobi for p <= 128; randomized SVD for p > 128)
    progress({ pct: 74, stage: 'Computing eigendecomposition' });
    checkHighDimAbort(signal);
    const useRsvd = p > 128;
    const eig = useRsvd
      ? randomizedSymmetricEigen(C, p, nComp, params.seed)
      : jacobiEigenSymmetric(C, p);
    const eigCols = useRsvd ? nComp : p;

    const eigenvalues: number[] = [];
    const variancePct: number[] = [];
    const cumulativePct: number[] = [];
    let cum = 0;
    for (let k = 0; k < nComp; k++) {
      const lam = eig.eigenvalues[k];
      const pct = totalVariance > 1e-15 ? (lam / totalVariance) * 100 : 0;
      cum += pct;
      eigenvalues.push(lam);
      variancePct.push(pct);
      cumulativePct.push(Math.min(100, cum));
    }

    const loadings: number[][] = Array.from({ length: p }, (_, f) =>
      Array.from({ length: nComp }, (__, c) => eig.eigenvectors[f * eigCols + c]),
    );

    // 4. Project scores: Scores[:, c] = sum_f X[:, f] * V[f, c] (4-feature unrolled per block)
    progress({ pct: 80, stage: 'Projecting principal component scores' });
    const scoreCols: Float32Array[] = Array.from({ length: nComp }, () => new Float32Array(n));
    for (let c = 0; c < nComp; c++) {
      checkHighDimAbort(signal);
      const out = scoreCols[c];
      let f = 0;
      for (; f + 3 < p; f += 4) {
        const w0 = loadings[f][c];
        const w1 = loadings[f + 1][c];
        const w2 = loadings[f + 2][c];
        const w3 = loadings[f + 3][c];
        const c0 = transformedCols[f];
        const c1 = transformedCols[f + 1];
        const c2 = transformedCols[f + 2];
        const c3 = transformedCols[f + 3];
        for (let i = 0; i < n; i++) {
          out[i] += c0[i] * w0 + c1[i] * w1 + c2[i] * w2 + c3[i] * w3;
        }
      }
      for (; f < p; f++) {
        const w = loadings[f][c];
        if (Math.abs(w) < 1e-15) continue;
        const col = transformedCols[f];
        for (let i = 0; i < n; i++) out[i] += col[i] * w;
      }
      progress({
        pct: 80 + Math.round(((c + 1) / nComp) * 19),
        stage: `Projected ${prefix}${c + 1}/${nComp}`,
      });
    }

    const channels = scoreCols.map((values, c) => {
      let mx = 1;
      for (let i = 0; i < values.length; i++) {
        const av = Math.abs(values[i]);
        if (av > mx) mx = av;
      }
      return {
        name: `${prefix}${c + 1}`,
        label: `${prefix}${c + 1} (${variancePct[c].toFixed(1)}%)`,
        values,
        range: Math.ceil(mx * 1.1),
      };
    });

    const summary: PcaSummary = {
      kind: 'pca',
      channels: [...input.channels],
      nComponents: nComp,
      totalVariance,
      eigenvalues,
      variancePct,
      cumulativePct,
      loadings,
      method: useRsvd ? 'rsvd' : 'jacobi',
    };

    progress({ pct: 100, stage: 'PCA complete' });
    return {
      channels,
      summary,
      warnings,
      elapsedMs: performance.now() - t0,
    };
  },
};
