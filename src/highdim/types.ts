// SPDX-License-Identifier: AGPL-3.0-only
// Core types, plugin contract, provenance schema, and memory guard for high-dimensional analysis.
import type { ScaleDef } from '../core/transforms';

export const HIGHDIM_ENGINE_VERSION = '1.0.0';

/** Default memory budget (bytes) before refusing or asking confirmation: 1.5 GB. */
export const DEFAULT_MEMORY_BUDGET_BYTES = Math.round(1.5 * 1024 * 1024 * 1024);

export type TransformSpec =
  | { kind: 'arcsinh'; defaultCofactor: number; cofactors?: Record<string, number> }
  | { kind: 'logicle'; scales: Record<string, ScaleDef> }
  | { kind: 'none' };

export type ScalingMode = 'none' | 'center' | 'zscore' | 'minmax';
export type DistanceMetric = 'euclidean' | 'cosine' | 'manhattan';
export type HighDimCategory = 'prep' | 'dimred' | 'cluster';

export interface ProgressUpdate {
  /** 0..100 */
  pct: number;
  stage: string;
  iteration?: number;
  totalIterations?: number;
  kl?: number;
  /** Optional downsampled 2D embedding preview [x0, y0, x1, y1, ...] */
  preview2d?: Float32Array;
}

export type ProgressCallback = (update: ProgressUpdate) => void;

export interface HighDimInput {
  /** Compensated/unmixed linear columns, one Float32Array(nEvents) per feature channel. */
  columns: Float32Array[];
  /** Feature channel names aligned with `columns`. */
  channels: string[];
  /** Number of events (rows). */
  nEvents: number;
  /** Optional integer sample index per event (0..sampleNames.length-1) for stratified/multi-sample ops. */
  sampleIds?: Int32Array;
  sampleNames?: string[];
  /** Optional integer group index per event. */
  groupIds?: Int32Array;
  transform: TransformSpec;
  scaling: ScalingMode;
  metric: DistanceMetric;
}

export interface DerivedChannelOutput {
  name: string;
  label?: string;
  values: Float32Array;
  range?: number;
  unit?: string;
  /** True for discrete integer-coded channels (cluster_id, metacluster_id, som_node, downsample_flag, sample_id). */
  categorical?: boolean;
  /** True when values for unselected events were extended by nearest-neighbour inference. */
  inferred?: boolean;
}

export interface PcaSummary {
  kind: 'pca';
  channels: string[];
  nComponents: number;
  totalVariance: number;
  eigenvalues: number[];
  variancePct: number[];
  cumulativePct: number[];
  /** loadings[featureIndex][componentIndex] */
  loadings: number[][];
  method: 'jacobi' | 'rsvd';
}

export interface DownsampleSummary {
  kind: 'downsample';
  mode: 'random' | 'density' | 'stratified';
  totalEvents: number;
  keptEvents: number;
  targetCount: number;
  flagChannel: string;
  k?: number;
  dEff?: number;
  knnApproximate?: boolean;
  knnRecall?: number;
}

export interface ConcatSummary {
  kind: 'concat';
  sourceSampleIds: string[];
  sourceSampleNames: string[];
  commonChannels: string[];
  droppedChannels: string[];
  totalEvents: number;
  perSampleCounts: number[];
  equalN?: number;
}

export interface TsneSummary {
  kind: 'tsne';
  dims: 2 | 3;
  perplexity: number;
  maxPerplexityError: number;
  iterationsRun: number;
  maxIterations: number;
  earlyStopped: boolean;
  learningRate: number;
  earlyExaggeration: number;
  theta: number;
  init: 'pca' | 'random';
  finalKl: number;
  klCurve: { iter: number; kl: number }[];
  nEmbedded: number;
  nInferred: number;
  knnApproximate?: boolean;
  knnRecall?: number;
  /** Standard scientific warning: tSNE inter-cluster distances and cluster sizes are not quantitative. */
  disclaimer: string;
}

export interface UmapSummary {
  kind: 'umap';
  dims: 2 | 3;
  nNeighbors: number;
  minDist: number;
  spread: number;
  a: number;
  b: number;
  epochs: number;
  negativeSampleRate: number;
  learningRate: number;
  initRequested: 'spectral' | 'pca' | 'random';
  initUsed: 'spectral' | 'pca' | 'random';
  nEmbedded: number;
  nInferred: number;
  knnApproximate?: boolean;
  knnRecall?: number;
}

export interface ClusterTableRow {
  /** 1-based cluster or metacluster ID. */
  id: number;
  label: string;
  count: number;
  /** Percentage of total analyzed events (0..100). */
  pct: number;
  /** Median transformed/scaled expression per feature channel. */
  medians: number[];
  /** Mean transformed/scaled expression per feature channel. */
  means: number[];
  /** Optional per-sample event counts aligned with summary.sampleNames. */
  perSampleCounts?: number[];
  /** Optional per-sample percentage of that sample's events (0..100). */
  perSamplePcts?: number[];
}

export interface MstEdge {
  u: number;
  v: number;
  weight: number;
}

export interface FlowSomSummary {
  kind: 'flowsom';
  gridX: number;
  gridY: number;
  nNodes: number;
  nMetaclusters: number;
  rlen: number;
  consensusRuns: number;
  channels: string[];
  /** Trained SOM codebook vectors in prepared feature space: codebook[nodeIdx][featIdx]. */
  codebook: number[][];
  /** Per-SOM-node median expression in prepared feature space: nodeMedians[nodeIdx][featIdx]. */
  nodeMedians: number[][];
  /** Number of events mapped to each SOM node (0..nNodes-1). */
  nodeCounts: number[];
  /** 1-based metacluster assignment for each SOM node (length nNodes). */
  nodeMetacluster: number[];
  /** Prim Minimum Spanning Tree edges over the SOM codebook graph (nNodes - 1 edges). */
  mstEdges: MstEdge[];
  /** Deterministic 2D layout positions for MST nodes: mstLayout[nodeIdx] = [x, y]. */
  mstLayout: [number, number][];
  /** Per-metacluster summary rows (1..nMetaclusters). */
  clusters: ClusterTableRow[];
  sampleNames?: string[];
  nodeChannel: string;
  metaclusterChannel: string;
  nTrained: number;
  inferredCount: number;
}

export interface PhenoGraphSummary {
  kind: 'phenograph';
  k: number;
  resolution: number;
  modularity: number;
  nClusters: number;
  channels: string[];
  clusters: ClusterTableRow[];
  sampleNames?: string[];
  clusterChannel: string;
  nClustered: number;
  nInferred: number;
  knnApproximate?: boolean;
  knnRecall?: number;
}

export interface KMeansSummary {
  kind: 'kmeans';
  k: number;
  nInit: number;
  iterationsRun: number;
  inertia: number;
  channels: string[];
  /** Cluster centroids in prepared feature space: centroids[clusterIdx][featIdx]. */
  centroids: number[][];
  clusters: ClusterTableRow[];
  sampleNames?: string[];
  clusterChannel: string;
  inferredCount: number;
}

export type HighDimSummary =
  | PcaSummary
  | DownsampleSummary
  | ConcatSummary
  | TsneSummary
  | UmapSummary
  | FlowSomSummary
  | PhenoGraphSummary
  | KMeansSummary;

export interface DerivedResult {
  channels: DerivedChannelOutput[];
  summary?: HighDimSummary;
  warnings: string[];
  /** Execution time in milliseconds. */
  elapsedMs?: number;
}

export interface AnalysisProvenance {
  runId: string;
  algorithmId: string;
  algorithmName: string;
  algorithmVersion: string;
  appVersion: string;
  timestamp: string;
  seed: number;
  params: Record<string, unknown>;
  features: string[];
  transform: TransformSpec;
  scaling: ScalingMode;
  metric: DistanceMetric;
  sourceSampleIds: string[];
  sourceSampleNames: string[];
  sourcePopId: string;
  sourcePopName: string;
  nEventsInput: number;
  nEventsComputed: number;
  downsampled: boolean;
  inferredCount?: number;
  elapsedMs?: number;
  warnings: string[];
}

export interface HighDimAlgorithm<TParams extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  name: string;
  category: HighDimCategory;
  version: string;
  description: string;
  defaultParams: TParams;
  /** Return an error message string if invalid, or null if valid. */
  validate(params: TParams, ctx?: { nEvents?: number; nFeatures?: number }): string | null;
  /** Pure deterministic computation (runs inside a Web Worker). */
  run(
    input: HighDimInput,
    params: TParams,
    progress: ProgressCallback,
    signal: AbortSignal,
  ): DerivedResult | Promise<DerivedResult>;
}

/** Index map linking each event of a concatenated pseudo-sample back to its original sample and event index. */
export interface ConcatIndexMap {
  sourceSampleIds: string[];
  sourceSampleNames: string[];
  /** Index into sourceSampleIds for each concatenated event. */
  sampleIdx: Int32Array;
  /** Event index within the source sample for each concatenated event. */
  eventIdx: Int32Array;
  /** Number of events taken from each source sample. */
  counts: number[];
  /** Total concatenated events. */
  totalEvents: number;
}

export interface MemoryCheckResult {
  estimatedBytes: number;
  budgetBytes: number;
  ok: boolean;
  message: string | null;
}

/**
 * Estimate peak working memory for an algorithm run.
 * Input matrix is events * features * 4 bytes; `overheadFactor` accounts for prepared matrix, kNN graph, and outputs.
 */
export function estimateMemoryBytes(nEvents: number, nFeatures: number, overheadFactor = 2.5): number {
  const base = Math.max(0, nEvents) * Math.max(1, nFeatures) * 4;
  return Math.ceil(base * overheadFactor);
}

export function checkMemoryBudget(
  nEvents: number,
  nFeatures: number,
  budgetBytes = DEFAULT_MEMORY_BUDGET_BYTES,
  overheadFactor = 2.5,
): MemoryCheckResult {
  const estimatedBytes = estimateMemoryBytes(nEvents, nFeatures, overheadFactor);
  const ok = estimatedBytes <= budgetBytes;
  const mb = (b: number) => `${(b / (1024 * 1024)).toFixed(0)} MB`;
  const gb = (b: number) => `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return {
    estimatedBytes,
    budgetBytes,
    ok,
    message: ok
      ? null
      : `Estimated working memory (${estimatedBytes >= 1024 ** 3 ? gb(estimatedBytes) : mb(estimatedBytes)}) exceeds the ${gb(budgetBytes)} safety limit for ${nEvents.toLocaleString()} events × ${nFeatures} features. Downsample first or raise the memory limit.`,
  };
}

/** Helper to throw a standard AbortError if cancelled. */
export function checkHighDimAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Analysis cancelled');
    err.name = 'AbortError';
    throw err;
  }
}
