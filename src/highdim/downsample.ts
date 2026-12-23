// SPDX-License-Identifier: AGPL-3.0-only
// DownSample algorithm: random (seeded Fisher-Yates), density-dependent (uniform-in-density via kNN),
// and interval/stratified (equal-N per sample/stratum). Never deletes events; outputs a flag channel (0/1).
import { findKnn } from './knn';
import { prepareMatrix } from './prep';
import { createRng, seededSampleIndices } from './rng';
import {
  checkHighDimAbort,
  HIGHDIM_ENGINE_VERSION,
  type DerivedResult,
  type DownsampleSummary,
  type HighDimAlgorithm,
  type HighDimInput,
  type ProgressCallback,
} from './types';

export type DownsampleMode = 'random' | 'density' | 'stratified';

export interface DownsampleParams extends Record<string, unknown> {
  mode: DownsampleMode;
  /** Desired total number of events (random/density) or events per stratum/sample (stratified). */
  targetCount: number;
  /** Number of neighbours for density-dependent local density estimation (default 10). */
  k: number;
  /** Seed for deterministic sampling. */
  seed: number;
  /** Output flag channel name (default 'downsample_flag'). */
  channelName: string;
}

export const DEFAULT_DOWNSAMPLE_PARAMS: DownsampleParams = {
  mode: 'random',
  targetCount: 10_000,
  k: 10,
  seed: 42,
  channelName: 'downsample_flag',
};

/**
 * Density-dependent sampling probability solver:
 *   rho_i ~ 1 / max(d_k(i), eps)^D_eff,   D_eff = min(p, 10)
 *   p_i = min(1, target / rho_i) = min(1, target * d_k(i)^D_eff)
 * Solves `target` by monotonic bisection so sum_i p_i == m.
 */
function solveDensityProbabilities(dk: Float32Array, dEff: number, targetCount: number): Float64Array {
  const n = dk.length;
  const probs = new Float64Array(n);
  if (n === 0) return probs;
  if (targetCount >= n) {
    probs.fill(1);
    return probs;
  }

  // Use log-space w_i = dEff * ln(max(d_k, eps)) to avoid overflow/underflow for D_eff up to 10
  let posMin = Infinity;
  for (let i = 0; i < n; i++) {
    const v = dk[i];
    if (Number.isFinite(v) && v > 0 && v < posMin) posMin = v;
  }
  const eps = Number.isFinite(posMin) ? posMin * 0.5 : 1e-6;
  const logInvRho = new Float64Array(n);
  let minLog = Infinity;
  let maxLog = -Infinity;
  for (let i = 0; i < n; i++) {
    const d = Number.isFinite(dk[i]) && dk[i] > eps ? dk[i] : eps;
    const lw = dEff * Math.log(d);
    logInvRho[i] = lw;
    if (lw < minLog) minLog = lw;
    if (lw > maxLog) maxLog = lw;
  }

  // p_i(logT) = min(1, exp(logT + logInvRho[i]))
  // At logT = -maxLog - 40 -> sum ~ 0; at logT = -minLog -> every p_i >= 1 -> sum = n
  let lo = -maxLog - 40;
  let hi = -minLog + 1;
  for (let it = 0; it < 64; it++) {
    const mid = 0.5 * (lo + hi);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const z = mid + logInvRho[i];
      sum += z >= 0 ? 1 : Math.exp(z);
    }
    if (sum < targetCount) lo = mid;
    else hi = mid;
    if (Math.abs(sum - targetCount) < 1e-4) break;
  }

  const logT = 0.5 * (lo + hi);
  for (let i = 0; i < n; i++) {
    const z = logT + logInvRho[i];
    probs[i] = z >= 0 ? 1 : Math.exp(z);
  }
  return probs;
}

export const downsampleAlgorithm: HighDimAlgorithm<DownsampleParams> = {
  id: 'downsample',
  name: 'DownSample',
  category: 'prep',
  version: HIGHDIM_ENGINE_VERSION,
  description: 'Subsample events randomly, by local density (preserving rare populations), or equally per sample without deleting data.',
  defaultParams: DEFAULT_DOWNSAMPLE_PARAMS,

  validate(params, ctx) {
    if (!['random', 'density', 'stratified'].includes(params.mode)) return 'Invalid downsample mode.';
    if (!Number.isFinite(params.targetCount) || params.targetCount < 1) return 'Target event count must be at least 1.';
    if (params.mode === 'density') {
      if (!Number.isFinite(params.k) || params.k < 2 || params.k > 200) return 'Density k must be between 2 and 200.';
      if (ctx?.nFeatures !== undefined && ctx.nFeatures < 1) return 'Density-dependent downsampling requires at least 1 feature channel.';
      if (ctx?.nEvents !== undefined && ctx.nEvents <= params.k) return `Not enough events (${ctx.nEvents}) for k=${params.k}.`;
    }
    if (params.channelName !== undefined && !params.channelName.trim()) return 'Output flag channel name is required.';
    return null;
  },

  run(input: HighDimInput, params: DownsampleParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult {
    const t0 = performance.now();
    checkHighDimAbort(signal);
    const n = input.nEvents;
    const warnings: string[] = [];
    const flag = new Float32Array(n);
    const channelName = (params.channelName ?? 'downsample_flag').trim() || 'downsample_flag';
    let kept = 0;
    let dEff: number | undefined;
    let knnApproximate: boolean | undefined;
    let knnRecall: number | undefined;

    if (n === 0) {
      warnings.push('No input events to downsample.');
    } else if (params.mode === 'random') {
      progress({ pct: 20, stage: 'Running seeded Fisher-Yates random subsample' });
      const m = Math.min(n, Math.floor(params.targetCount));
      const idx = seededSampleIndices(n, m, params.seed, true);
      for (let i = 0; i < idx.length; i++) flag[idx[i]] = 1;
      kept = idx.length;
      if (params.targetCount > n) {
        warnings.push(`Requested ${params.targetCount.toLocaleString()} events, but only ${n.toLocaleString()} available; all events kept.`);
      }
    } else if (params.mode === 'stratified') {
      progress({ pct: 20, stage: 'Stratifying events across samples' });
      const perStratum = Math.max(1, Math.floor(params.targetCount));
      if (input.sampleIds && input.sampleIds.length === n) {
        const buckets = new Map<number, number[]>();
        for (let i = 0; i < n; i++) {
          const sid = input.sampleIds[i];
          let b = buckets.get(sid);
          if (!b) buckets.set(sid, (b = []));
          b.push(i);
        }
        const keys = [...buckets.keys()].sort((a, b) => a - b);
        for (let si = 0; si < keys.length; si++) {
          checkHighDimAbort(signal);
          const arr = buckets.get(keys[si])!;
          const take = Math.min(arr.length, perStratum);
          if (take < perStratum) {
            const label = input.sampleNames?.[keys[si]] ?? `Sample ${keys[si] + 1}`;
            warnings.push(`${label}: only ${arr.length.toLocaleString()} events available (< ${perStratum.toLocaleString()}); kept all.`);
          }
          const picked = seededSampleIndices(arr.length, take, params.seed + si * 7919, true);
          for (let j = 0; j < picked.length; j++) {
            flag[arr[picked[j]]] = 1;
            kept++;
          }
        }
      } else {
        // Uniform interval stride across the event order (deterministic)
        const m = Math.min(n, perStratum);
        if (m === n) {
          flag.fill(1);
          kept = n;
        } else {
          const step = n / m;
          for (let j = 0; j < m; j++) {
            const idx = Math.min(n - 1, Math.floor(j * step));
            if (flag[idx] === 0) {
              flag[idx] = 1;
              kept++;
            }
          }
        }
      }
    } else {
      // Density-dependent downsampling
      const p = input.columns.length;
      if (p < 1) throw new Error('Density-dependent downsampling requires at least 1 feature channel.');
      progress({ pct: 5, stage: 'Transforming and scaling features' });
      const prep = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
      checkHighDimAbort(signal);

      const k = Math.max(2, Math.min(Math.floor(params.k), n - 1));
      dEff = Math.min(p, 10);
      const knn = findKnn(prep.data, n, p, k, {
        metric: input.metric,
        seed: params.seed,
        progress: (u) => progress({ pct: 10 + Math.round(u.pct * 0.75), stage: u.stage }),
        signal,
      });
      knnApproximate = knn.approximate;
      knnRecall = knn.measuredRecall;
      if (knnApproximate && knnRecall !== undefined && knnRecall < 0.9) {
        warnings.push(`Approximate kNN recall measured at ${(knnRecall * 100).toFixed(1)}% (<90%).`);
      }

      progress({ pct: 88, stage: 'Solving uniform-in-density retention probabilities' });
      const dk = new Float32Array(n);
      for (let i = 0; i < n; i++) dk[i] = knn.distances[i * k + (k - 1)];

      const target = Math.min(n, Math.floor(params.targetCount));
      const probs = solveDensityProbabilities(dk, dEff, target);
      const rng = createRng(params.seed ^ 0x9e3779b9);
      for (let i = 0; i < n; i++) {
        if (rng.next() < probs[i]) {
          flag[i] = 1;
          kept++;
        }
      }
      if (params.targetCount > n) {
        warnings.push(`Requested ${params.targetCount.toLocaleString()} events, but only ${n.toLocaleString()} available.`);
      }
    }

    progress({ pct: 100, stage: 'DownSample complete' });
    const summary: DownsampleSummary = {
      kind: 'downsample',
      mode: params.mode,
      totalEvents: n,
      keptEvents: kept,
      targetCount: Math.floor(params.targetCount),
      flagChannel: channelName,
      ...(params.mode === 'density' ? { k: Math.floor(params.k), dEff, knnApproximate, knnRecall } : {}),
    };

    return {
      channels: [
        {
          name: channelName,
          label: `DownSample (${params.mode})`,
          values: flag,
          range: 2,
          categorical: true,
        },
      ],
      summary,
      warnings,
      elapsedMs: performance.now() - t0,
    };
  },
};
