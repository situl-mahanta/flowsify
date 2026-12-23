// SPDX-License-Identifier: AGPL-3.0-only
// Shared high-dimensional data preparation: feature selection, arcsinh / logicle transforms, scaling, and distances.
import { isDerivedChannel, type Workspace } from '../core/model';
import { isScatterOrTime, makeScale, type ScaleDef } from '../core/transforms';
import type { DistanceMetric, ScalingMode, TransformSpec } from './types';

export const DEFAULT_COFACTOR_FLOW = 150;
export const DEFAULT_COFACTOR_CYTOF = 5;

/** Exact arcsinh transform: y = asinh(x / c) = ln(x/c + sqrt((x/c)^2 + 1)). */
export function arcsinhForward(x: number, cofactor: number): number {
  const c = cofactor > 0 ? cofactor : DEFAULT_COFACTOR_FLOW;
  return Math.asinh(x / c);
}

/** Exact inverse arcsinh transform: x = c * sinh(y). */
export function arcsinhInverse(y: number, cofactor: number): number {
  const c = cofactor > 0 ? cofactor : DEFAULT_COFACTOR_FLOW;
  return c * Math.sinh(y);
}

/** Pick default fluorescence channels across the given samples (excludes scatter, time, H/W, and derived channels). */
export function selectDefaultFeatures(ws: Workspace, sampleIds?: string[]): string[] {
  const targetSamples = sampleIds?.length
    ? ws.samples.filter((s) => sampleIds.includes(s.id))
    : ws.samples;
  if (!targetSamples.length) return [];
  // Intersect channels across selected samples (preserving first sample order)
  const first = targetSamples[0].channels.map((c) => c.name);
  const sets = targetSamples.slice(1).map((s) => new Set(s.channels.map((c) => c.name)));
  const common = first.filter((ch) => sets.every((st) => st.has(ch)));
  return common.filter((c) => !isScatterOrTime(c) && !/-[HW]$/i.test(c) && !isDerivedChannel(ws, c));
}

/** Warn when fewer than 3 or more than 60 features are selected. */
export function featureCountWarning(nFeatures: number): string | null {
  if (nFeatures < 3) return `Only ${nFeatures} feature${nFeatures === 1 ? '' : 's'} selected (recommended: 3–60 fluorescence channels).`;
  if (nFeatures > 60) return `${nFeatures} features selected (>60); high dimensionality increases runtime and distance concentration.`;
  return null;
}

/** Heuristic to detect whether a dataset looks like mass cytometry (CyTOF) based on channel names or $CYT keyword. */
export function looksLikeCytof(ws: Workspace, sampleIds?: string[]): boolean {
  const samples = sampleIds?.length ? ws.samples.filter((s) => sampleIds.includes(s.id)) : ws.samples;
  for (const s of samples) {
    const cyt = (s.info?.cytometer ?? s.instrument ?? '').toLowerCase();
    if (/cytof|helios|xt|hyperion|mass/.test(cyt)) return true;
    const metalCount = s.channels.filter((c) => /^(?:[A-Z][a-z]?\d{2,3}|\d{2,3}[A-Z][a-z]?)(Di)?$/i.test(c.name)).length;
    if (metalCount >= 6) return true;
  }
  return false;
}

/** Transform a single compensated linear column according to TransformSpec (allocates a new Float32Array). */
export function transformColumn(src: Float32Array, channel: string, spec: TransformSpec): Float32Array {
  const n = src.length;
  const out = new Float32Array(n);
  if (spec.kind === 'none') {
    for (let i = 0; i < n; i++) {
      const v = src[i];
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }
  if (spec.kind === 'arcsinh') {
    const c = spec.cofactors?.[channel] ?? spec.defaultCofactor;
    const invC = 1 / (c > 0 ? c : DEFAULT_COFACTOR_FLOW);
    for (let i = 0; i < n; i++) {
      const v = src[i];
      out[i] = Number.isFinite(v) ? Math.asinh(v * invC) : 0;
    }
    return out;
  }
  // logicle (reuses FlowState's existing Parks-Roederer-Moore scale)
  const def: ScaleDef = spec.scales[channel] ?? { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
  const sc = makeScale(def);
  for (let i = 0; i < n; i++) {
    const v = src[i];
    const d = Number.isFinite(v) ? sc.fwd(v) : 0;
    out[i] = Number.isFinite(d) ? d : 0;
  }
  return out;
}

export interface FeatureStats {
  mean: Float64Array;
  sd: Float64Array;
  min: Float64Array;
  max: Float64Array;
}

export interface PreparedMatrix {
  /** Row-major n × p Float32Array (event i, feature j at i * p + j). */
  data: Float32Array;
  n: number;
  p: number;
  stats: FeatureStats;
}

/**
 * Transform and scale columns into a compact row-major Float32Array (n × p).
 * Non-finite inputs are replaced with the feature mean (or 0 if all non-finite).
 */
export function prepareMatrix(
  columns: Float32Array[],
  channels: string[],
  transform: TransformSpec,
  scaling: ScalingMode,
): PreparedMatrix {
  const p = columns.length;
  const n = p > 0 ? columns[0].length : 0;
  const data = new Float32Array(n * p);
  const mean = new Float64Array(p);
  const sd = new Float64Array(p);
  const min = new Float64Array(p);
  const max = new Float64Array(p);

  for (let j = 0; j < p; j++) {
    const transformed = transformColumn(columns[j], channels[j] ?? `ch${j}`, transform);
    let sum = 0;
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = transformed[i];
      sum += v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const mu = n > 0 ? sum / n : 0;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const d = transformed[i] - mu;
      sq += d * d;
    }
    const sigma = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
    mean[j] = mu;
    sd[j] = sigma;
    min[j] = Number.isFinite(mn) ? mn : 0;
    max[j] = Number.isFinite(mx) ? mx : 0;

    if (scaling === 'zscore') {
      const invS = sigma > 1e-12 ? 1 / sigma : 0;
      for (let i = 0; i < n; i++) data[i * p + j] = (transformed[i] - mu) * invS;
    } else if (scaling === 'center') {
      for (let i = 0; i < n; i++) data[i * p + j] = transformed[i] - mu;
    } else if (scaling === 'minmax') {
      const span = mx - mn;
      const invSpan = span > 1e-12 ? 1 / span : 0;
      for (let i = 0; i < n; i++) data[i * p + j] = (transformed[i] - mn) * invSpan;
    } else {
      for (let i = 0; i < n; i++) data[i * p + j] = transformed[i];
    }
  }

  return { data, n, p, stats: { mean, sd, min, max } };
}

/** Euclidean squared distance between row a and row b in row-major matrix X (stride p). */
export function distEuclideanSq(X: Float32Array, aOff: number, bOff: number, p: number): number {
  let s = 0;
  for (let j = 0; j < p; j++) {
    const d = X[aOff + j] - X[bOff + j];
    s += d * d;
  }
  return s;
}

/** Distance between row a and row b in row-major matrix X (stride p). */
export function rowDistance(X: Float32Array, aOff: number, bOff: number, p: number, metric: DistanceMetric): number {
  if (metric === 'euclidean') {
    let s = 0;
    for (let j = 0; j < p; j++) {
      const d = X[aOff + j] - X[bOff + j];
      s += d * d;
    }
    return Math.sqrt(s);
  }
  if (metric === 'manhattan') {
    let s = 0;
    for (let j = 0; j < p; j++) s += Math.abs(X[aOff + j] - X[bOff + j]);
    return s;
  }
  // cosine distance: 1 - (a·b)/(||a|| ||b||)
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let j = 0; j < p; j++) {
    const va = X[aOff + j];
    const vb = X[bOff + j];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na * nb);
  if (denom <= 1e-12) return 1;
  const cos = Math.max(-1, Math.min(1, dot / denom));
  return 1 - cos;
}
