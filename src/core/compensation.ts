// Spillover / compensation math.
// Spillover matrix S: rows = fluorochrome (primary detector), cols = detectors. observed = true * S
// Compensated = observed * S^-1

export function invertMatrix(m: number[][]): number[][] {
  const n = m.length;
  const a = m.map((r) => r.slice());
  const inv = m.map((_, i) => m.map((__, j) => (i === j ? 1 : 0)));
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-14) throw new Error('Spillover matrix is singular');
    if (piv !== col) {
      [a[piv], a[col]] = [a[col], a[piv]];
      [inv[piv], inv[col]] = [inv[col], inv[piv]];
    }
    const d = a[col][col];
    for (let j = 0; j < n; j++) {
      a[col][j] /= d;
      inv[col][j] /= d;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = a[r][col];
      if (f === 0) continue;
      for (let j = 0; j < n; j++) {
        a[r][j] -= f * a[col][j];
        inv[r][j] -= f * inv[col][j];
      }
    }
  }
  return inv;
}

/**
 * Apply compensation in place to copies of the matrix channels.
 * data: all channels of the sample; idx: indices (into data) of the matrix channels, in matrix order.
 * Returns a new array of channels where matrix channels are compensated (others shared).
 */
export function compensate(data: Float32Array[], idx: number[], spill: number[][]): Float32Array[] {
  const n = idx.length;
  const inv = invertMatrix(spill);
  const out = data.slice();
  if (!n) return out;
  const nEv = data[idx[0]].length;
  const src = idx.map((i) => data[i]);
  const dst = idx.map(() => new Float32Array(nEv));
  const row = new Float64Array(n);
  const invFlat = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) invFlat[i * n + j] = inv[i][j];
  for (let e = 0; e < nEv; e++) {
    for (let i = 0; i < n; i++) row[i] = src[i][e];
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += row[i] * invFlat[i * n + j];
      dst[j][e] = s;
    }
  }
  idx.forEach((ci, k) => (out[ci] = dst[k]));
  return out;
}

export function identity(n: number): number[][] {
  return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)));
}

/**
 * Compute a spillover matrix from single-stained controls.
 * For each control k (assigned to channel k): spill[k][j] = (medPos_j - medNeg_j) / (medPos_k - medNeg_k)
 * pos/neg: per control, arrays of (uncompensated) channel values for the positive and negative events.
 */
export function spilloverFromControls(
  controls: { pos: Float32Array[]; neg: Float32Array[] }[], // controls[k].pos[j] = values of detector j in positive events
): number[][] {
  const n = controls.length;
  const S = identity(n);
  for (let k = 0; k < n; k++) {
    const c = controls[k];
    const medPos = c.pos.map(median);
    const medNeg = c.neg.map(median);
    const denom = medPos[k] - medNeg[k];
    for (let j = 0; j < n; j++) {
      if (j === k) continue;
      const v = denom !== 0 ? (medPos[j] - medNeg[j]) / denom : 0;
      S[k][j] = Number.isFinite(v) ? Math.max(0, v) : 0;
    }
  }
  return S;
}

export function median(a: Float32Array): number {
  if (!a.length) return NaN;
  const s = Float32Array.from(a).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 1-norm (maximum absolute column sum) of a square matrix. */
export function matrixNorm1(m: number[][]): number {
  const n = m.length;
  let mx = 0;
  for (let j = 0; j < n; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += Math.abs(m[i][j]);
    if (s > mx) mx = s;
  }
  return mx;
}

export const COMP_MAX_COND = 1e8;

/**
 * Invert spillover matrix S with Gauss-Jordan partial pivoting and check its 1-norm condition number
 * cond_1(S) = ||S||_1 * ||S^-1||_1. Rejects singular or ill-conditioned matrices (cond > maxCond).
 */
export function invertMatrixChecked(m: number[][], maxCond = COMP_MAX_COND): { inv: number[][]; cond: number } {
  const n = m.length;
  if (!n) return { inv: [], cond: 1 };
  const inv = invertMatrix(m);
  const cond = matrixNorm1(m) * matrixNorm1(inv);
  if (!Number.isFinite(cond) || cond > maxCond) {
    throw new Error(`Spillover matrix is near-singular (condition number ${Number.isFinite(cond) ? cond.toExponential(2) : '∞'} > ${maxCond.toExponential(0)})`);
  }
  return { inv, cond };
}

/**
 * Compute compensated Float32Array columns ONLY for the requested matrix columns `targetCols`
 * (indices into `idx`, 0..n-1): c_j = sum_k r_k * Sinv[k][j].
 * Used during live slider dragging so unaffected channels are never recomputed on pointer move.
 */
export function compensateChannels(
  data: Float32Array[],
  idx: number[],
  spill: number[][],
  targetCols: number[],
  maxCond = COMP_MAX_COND,
): { inv: number[][]; cond: number; channels: Map<number, Float32Array> } {
  const n = idx.length;
  const { inv, cond } = invertMatrixChecked(spill, maxCond);
  const channels = new Map<number, Float32Array>();
  if (!n || !targetCols.length) return { inv, cond, channels };
  const uniq = [...new Set(targetCols.filter((c) => c >= 0 && c < n))];
  if (!uniq.length) return { inv, cond, channels };
  const nEv = data[idx[0]].length;
  const src = idx.map((i) => data[i]);
  for (const col of uniq) {
    const out = new Float32Array(nEv);
    const weights = new Float64Array(n);
    for (let k = 0; k < n; k++) weights[k] = inv[k][col];
    for (let e = 0; e < nEv; e++) {
      let s = 0;
      for (let k = 0; k < n; k++) s += src[k][e] * weights[k];
      out[e] = s;
    }
    channels.set(idx[col], out);
  }
  return { inv, cond, channels };
}

// ------------------------------------------------------------------ slider stepping (pure)

export const COMP_MIN_PCT = -10;
export const COMP_MAX_PCT = 100;
export const COMP_TRACK_MIN_PCT = 0;
export const COMP_TRACK_MAX_PCT = 100;

/** Clamp percentage to [-10, 100] and snap to 0.01 %. */
export function clampCompPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  const c = Math.max(COMP_MIN_PCT, Math.min(COMP_MAX_PCT, pct));
  return Math.round(c * 100) / 100;
}

/** Map a normalized track fraction t in [0, 1] onto 0..100 % snapped to 0.01 %. */
export function snapCompPctFromTrack(t: number): number {
  const cl = Math.max(0, Math.min(1, t));
  return clampCompPct(COMP_TRACK_MIN_PCT + cl * (COMP_TRACK_MAX_PCT - COMP_TRACK_MIN_PCT));
}

/** Track click (off-thumb): move 1 % toward the clicked track fraction (never jump to click). */
export function stepCompTrackClick(currentPct: number, clickTrackPct: number): number {
  if (Math.abs(clickTrackPct - currentPct) < 1e-9) return clampCompPct(currentPct);
  const dir = clickTrackPct > currentPct ? 1 : -1;
  return clampCompPct(currentPct + dir * 1);
}

/** Fine-tuner button step: single click = 0.01 %, Shift+click = 0.1 %. */
export function stepCompFine(currentPct: number, dir: -1 | 1, shiftKey = false): number {
  const step = shiftKey ? 0.1 : 0.01;
  return clampCompPct(currentPct + dir * step);
}

/** Keyboard step when focused: Arrow = 0.01 %, Shift = 0.1 %, Ctrl/Meta = 1 %, Home = 0, End = 100. */
export function stepCompKey(
  currentPct: number,
  key: string,
  mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): number | null {
  if (key === 'Home') return 0;
  if (key === 'End') return 100;
  const dir = key === 'ArrowRight' || key === 'ArrowUp' ? 1 : key === 'ArrowLeft' || key === 'ArrowDown' ? -1 : 0;
  if (!dir) return null;
  const step = mods.ctrlKey || mods.metaKey ? 1 : mods.shiftKey ? 0.1 : 0.01;
  return clampCompPct(currentPct + dir * step);
}

