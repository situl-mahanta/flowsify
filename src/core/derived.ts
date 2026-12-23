// Derived (computed) channels: spectral unmixing, MESF/ERF fluorescence calibration, scatter size calibration.
// Definitions live in the workspace (Workspace.derived) and carry their output channel names, so the channel lists work
// without computing anything. The engine computes outputs lazily per sample and caches them.
import { calibratedRangePosition, toMesf, type MesfCalibratedRange } from './mesf';
import { buildSizeCurve, scatterToCrossSection, scatterToDiameter, type ParticleModel, type ScatterSetup } from './scattercal';
import { resolveDetectors, unmix, type UnmixDef } from './unmix';
import type { AnalysisProvenance, HighDimSummary } from '../highdim/types';

export interface DerivedOutput {
  name: string;
  label?: string;
  range: number;
  /** physical unit of the values, shown with the channel name in axis titles, e.g. 'nm' for a diameter */
  unit?: string;
  /** true for integer-coded discrete channels (cluster_id, metacluster_id, downsample_flag, sample_id) */
  categorical?: boolean;
  /** true if some or all values were inferred from a downsampled subset rather than directly computed */
  inferred?: boolean;
}

interface DerivedBase {
  id: string;
  name: string;
  outputs: DerivedOutput[];
  /** Restrict to these samples; default: every sample that has the input channels. */
  samples?: string[];
  created?: string;
}

export interface UnmixDerived extends DerivedBase {
  kind: 'unmix';
  unmix: UnmixDef;
  /** editor state (controls, populations) so the definition can be edited after reload */
  setup?: unknown;
}

export interface MesfDerived extends DerivedBase {
  kind: 'mesf';
  channel: string;
  unit: string; // MESF, ERF, MEFL, ABC ...
  fit: { method: 'log' | 'weightedLog' | 'linear'; slope: number; intercept: number; r2: number };
  /**
   * Range covered by the beads used in the fit: lowest and highest bead median (MFI) and their calibrated values
   * (`mesf`, in `unit`), plus the blank detection threshold if there was a blank. Values outside are extrapolated;
   * statistics tables mark them. Absent in workspaces saved before it was recorded (no marks then).
   */
  calibratedRange?: MesfCalibratedRange;
  /** Provenance for reporting (MIFlowCyt-EV): bead sample, kit, lot, medians and reference values. */
  beads?: { sampleName?: string; kit?: string; lot?: string; medians: number[]; refs: (number | null)[]; threshold?: number };
}

export interface SizeDerived extends DerivedBase {
  kind: 'size';
  channel: string;
  nm2PerAu: number;
  setup: ScatterSetup;
  model: ParticleModel;
  rangeNm?: [number, number];
  /**
   * Stretches where the log-log slope of σ(d) falls below this are reported as low size resolution (default
   * DEFAULT_MIN_LOG_SLOPE, 0.5). Definitions without `lowSlopeBands` (saved before) end the valid range there instead.
   */
  minLogSlope?: number;
  /**
   * true: low-slope stretches of a still rising σ(d) stay in the valid range (sized, reported as low-resolution bands);
   * the range ends only at a local maximum or the range limit. Absent (workspaces saved before this was introduced):
   * the range ends at the first low-slope stretch, as it did when the calibration was made, so stored results do not
   * change until the calibration is updated.
   */
  lowSlopeBands?: boolean;
  /** Bead fit summary for reporting. */
  fit?: { method: string; halfAngleDeg: number; r2Log: number; cvPct: number; beads: { name: string; diameterNm: number; measured: number; residualPct: number }[] };
}

/**
 * High-dimensional analysis derived channels (PCA, DownSample, UMAP, tSNE, FlowSOM, PhenoGraph, k-means, ...).
 * Binary Float32Array columns live in `engine.computedDerived` (and `.flowstate.zip` / IndexedDB) rather than workspace JSON.
 */
export interface HighDimDerived extends DerivedBase {
  kind: 'highdim';
  algorithmId: string;
  provenance: AnalysisProvenance;
  summary?: HighDimSummary;
  /** Name of the companion 0/1 inferred flag channel if unembedded events were extrapolated. */
  inferredChannel?: string;
}

export type DerivedDef = UnmixDerived | MesfDerived | SizeDerived | HighDimDerived;

/** Input channels a definition reads (detectors for unmixing, feature channels for high-dim). */
export function derivedInputs(d: DerivedDef): string[] {
  if (d.kind === 'unmix') return d.unmix.detectors;
  if (d.kind === 'highdim') return d.provenance.features;
  return [d.channel];
}

export interface DerivedSource {
  /** raw (uncompensated) columns of the sample, indexed like the FCS channels */
  rawColumns: Float32Array[];
  rawNames: string[];
  /** channel values as used for gating (compensated, may itself be derived) */
  channel(name: string): Float32Array | null;
}

/** Compute the outputs of one definition for one sample, or null if the sample lacks inputs. */
export function computeDerived(d: DerivedDef, src: DerivedSource): Float32Array[] | null {
  if (d.kind === 'highdim') return null; // high-dim buffers are computed in a Web Worker and held in engine.computedDerived
  if (d.kind === 'unmix') {
    const idx = resolveDetectors(d.unmix, src.rawNames);
    if (idx.some((i) => i < 0)) return null;
    return unmix(d.unmix, src.rawColumns, idx);
  }
  const v = src.channel(d.channel);
  if (!v) return null;
  // MFI <= 0 under a log fit -> 0 (the limit of the power law): the events keep their rank, so medians and percentiles
  // of dim populations are those of the MFI; the geometric mean uses the positive values only
  if (d.kind === 'mesf') return [toMesf(d.fit, v, { nonPositive: 'zero' })];
  const curve = buildSizeCurve(d.model, d.setup, {
    ...(d.rangeNm ? { rangeNm: d.rangeNm } : {}),
    ...(d.minLogSlope !== undefined ? { minLogSlope: d.minLogSlope } : {}),
    ...(d.lowSlopeBands ? {} : { endAtLowSlope: true }),
  });
  const out = [scatterToDiameter(curve, v, { nm2PerAu: d.nm2PerAu })];
  if (d.outputs.length > 1) out.push(scatterToCrossSection(v, d.nm2PerAu));
  return out;
}

/** Statistics that are intensity levels in the channel's unit (spreads and percentages are not compared with a range). */
const LEVEL_STATS = new Set(['mean', 'median', 'geomean', 'mode', 'percentile', 'min', 'max']);

/**
 * Note for a statistic of a calibrated fluorescence (MESF ...) channel whose value lies outside the bead range of its
 * calibration (extrapolated), else null. `stat`: StatKind of the column; only level statistics (mean, median,
 * geometric mean, mode, percentiles, min, max) are checked. Calibrations without a stored range give null.
 */
export function calibratedRangeNote(derived: readonly DerivedDef[] | undefined, channel: string | undefined, stat: string, value: number): string | null {
  if (!channel || !LEVEL_STATS.has(stat) || !Number.isFinite(value)) return null;
  const d = derived?.find((x) => x.kind === 'mesf' && x.outputs.some((o) => o.name === channel)) as MesfDerived | undefined;
  const r = d?.calibratedRange;
  if (!d || !r || !Array.isArray(r.mesf)) return null;
  const pos = calibratedRangePosition(r, value);
  if (pos !== 'below' && pos !== 'above') return null;
  const f = (v: number) => Number(v.toPrecision(4)).toLocaleString('en-US', { maximumFractionDigits: 6 });
  const thr = pos === 'below' && Number.isFinite(r.blankThresholdMesf) && value < (r.blankThresholdMesf as number) ? `; also below the detection threshold (${f(r.blankThresholdMesf as number)} ${d.unit})` : '';
  return `Outside the calibrated bead range (${f(r.mesf[0])} to ${f(r.mesf[1])} ${d.unit}): ${pos === 'below' ? 'below the dimmest' : 'above the brightest'} bead in the fit, extrapolated${thr}.`;
}

export function derivedSummary(d: DerivedDef): string {
  if (d.kind === 'unmix') return `${d.unmix.endmembers.length} fluorochromes, ${d.unmix.detectors.length} detectors, ${d.unmix.method.toUpperCase()}`;
  if (d.kind === 'mesf') return `${d.channel} to ${d.unit}, slope ${d.fit.slope.toFixed(3)}, R² ${d.fit.r2.toFixed(4)}`;
  if (d.kind === 'highdim') {
    const p = d.provenance;
    if (d.summary?.kind === 'pca') {
      const cum2 = d.summary.cumulativePct[Math.min(1, d.summary.cumulativePct.length - 1)] ?? 0;
      return `PCA (${d.outputs.length} PCs, ${p.features.length} features, ${p.nEventsComputed.toLocaleString('en-US')} events, PC1+2 ${cum2.toFixed(1)}%)`;
    }
    if (d.summary?.kind === 'downsample') {
      return `DownSample (${d.summary.mode}, ${d.summary.keptEvents.toLocaleString('en-US')}/${d.summary.totalEvents.toLocaleString('en-US')} events, seed ${p.seed})`;
    }
    if (d.summary?.kind === 'tsne') {
      const inf = d.summary.nInferred > 0 ? ` + ${d.summary.nInferred.toLocaleString('en-US')} inferred` : '';
      return `t-SNE (${d.summary.dims}D, perp ${d.summary.perplexity}, ${d.summary.iterationsRun} iters, KL ${d.summary.finalKl.toFixed(3)}, ${d.summary.nEmbedded.toLocaleString('en-US')}${inf}, seed ${p.seed})`;
    }
    if (d.summary?.kind === 'umap') {
      const inf = d.summary.nInferred > 0 ? ` + ${d.summary.nInferred.toLocaleString('en-US')} inferred` : '';
      return `UMAP (${d.summary.dims}D, k=${d.summary.nNeighbors}, min_dist=${d.summary.minDist}, ${d.summary.epochs} epochs, ${d.summary.nEmbedded.toLocaleString('en-US')}${inf}, seed ${p.seed})`;
    }
    if (d.summary?.kind === 'flowsom') {
      return `FlowSOM (${d.summary.gridX}×${d.summary.gridY} SOM, ${d.summary.nMetaclusters} metaclusters, ${p.nEventsInput.toLocaleString('en-US')} events, seed ${p.seed})`;
    }
    if (d.summary?.kind === 'phenograph') {
      const inf = d.summary.nInferred > 0 ? ` + ${d.summary.nInferred.toLocaleString('en-US')} inferred` : '';
      return `PhenoGraph (k=${d.summary.k}, γ=${d.summary.resolution}, ${d.summary.nClusters} clusters, Q=${d.summary.modularity.toFixed(3)}, ${d.summary.nClustered.toLocaleString('en-US')}${inf}, seed ${p.seed})`;
    }
    if (d.summary?.kind === 'kmeans') {
      return `k-means (k=${d.summary.k}, ${d.summary.nInit} restarts, ${p.nEventsInput.toLocaleString('en-US')} events, seed ${p.seed})`;
    }
    return `${p.algorithmName} (${d.outputs.length} channels, ${p.features.length} features, ${p.nEventsComputed.toLocaleString('en-US')} events, seed ${p.seed})`;
  }
  return `${d.channel} to diameter, ${d.setup.wavelengthNm} nm, half-angle ${d.setup.geometry.halfAngleDeg.toFixed(1)}°, ${d.nm2PerAu.toPrecision(3)} nm²/a.u.`;
}
