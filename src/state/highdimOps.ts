// SPDX-License-Identifier: AGPL-3.0-only
// Workspace orchestration for High-Dimensional Analysis (DownSample, Concatenate, PCA, and future algorithms).
import type { DerivedOutput, HighDimDerived } from '../core/derived';
import { engine } from '../core/engine';
import {
  GATE_COLORS,
  popById,
  uid,
  type Population,
  type SampleRef,
} from '../core/model';
import type { ScaleDef } from '../core/transforms';
import { concatenateSamples, pushBackDerivedToSources, type ConcatSourceSample } from '../highdim/concat';
import { computeClusterTable, inferLabelsByKnnVote } from '../highdim/clusterUtils';
import { inferUnembeddedByKnn } from '../highdim/embedUtils';
import { assignToFlowSomCodebook } from '../highdim/flowsom';
import { assignToNearestCentroid } from '../highdim/kmeans';
import { prepareMatrix } from '../highdim/prep';
import { getHighDimAlgorithm } from '../highdim/registry';
import {
  HIGHDIM_ENGINE_VERSION,
  type AnalysisProvenance,
  type ConcatSummary,
  type DerivedResult,
  type DistanceMetric,
  type HighDimInput,
  type HighDimSummary,
  type ProgressCallback,
  type ScalingMode,
  type TransformSpec,
} from '../highdim/types';
import { APP_STAGE } from '../legal/meta';
import { runHighDimJob } from '../workers/highdimJobs';
import { freeChannelName, upsertDerived } from './derivedOps';
import { defaultPlotSize, newPlotItem, useStore } from './store';
import { addItems, findFreeSlot } from '../ui/layoutOps';

function linearScaleForOutput(values: Float32Array, categorical?: boolean): ScaleDef {
  if (categorical) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return { type: 'linear', min: -0.5, max: 1.5 };
    return { type: 'linear', min: Math.floor(min) - 0.5, max: Math.ceil(max) + 0.5 };
  }
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return { type: 'linear', min: -5, max: 5 };
  }
  const pad = (max - min) * 0.06;
  return { type: 'linear', min: min - pad, max: max + pad };
}

export interface RunAnalysisRequest {
  algorithmId: string;
  sampleId: string;
  popId: string; // 'root' or population id
  features: string[];
  transform: TransformSpec;
  scaling: ScalingMode;
  metric: DistanceMetric;
  params: Record<string, unknown>;
  /** Optional custom name for the derived definition. */
  runName?: string;
  /** Create a DownSample population gate automatically when algorithmId === 'downsample'. Default true. */
  createDownsampleGate?: boolean;
  memoryBudgetBytes?: number;
  bypassMemoryGuard?: boolean;
  progress?: ProgressCallback;
  signal?: AbortSignal;
}

export interface RunAnalysisOutcome {
  def: HighDimDerived;
  result: DerivedResult;
  createdPopId?: string;
}

/**
 * Execute a registered high-dimensional algorithm on a loaded sample & gated population,
 * scatter outputs back onto the sample's full event array (`NaN` for events outside the gate),
 * persist in `engine.computedDerived`, and register a `HighDimDerived` definition in the workspace.
 */
export async function runHighDimAnalysis(req: RunAnalysisRequest): Promise<RunAnalysisOutcome> {
  const st = useStore.getState();
  const ws = st.ws;
  const alg = getHighDimAlgorithm(req.algorithmId);
  if (!alg) throw new Error(`Algorithm "${req.algorithmId}" is not registered.`);

  const sample = ws.samples.find((s) => s.id === req.sampleId);
  const sd = engine.samples.get(req.sampleId);
  if (!sample || !sd) throw new Error('Selected sample has no loaded event data.');

  const pop = req.popId && req.popId !== 'root' ? popById(ws, req.popId) : null;
  const popId = pop ? pop.id : 'root';
  const popName = pop ? pop.name : 'All Events';

  const indices = engine.population(ws, req.sampleId, popId);
  const nEvents = indices.length;
  if (nEvents < 2) throw new Error(`Selected population "${popName}" has fewer than 2 events.`);

  // Extract compensated / unmixed linear values for the gated subset
  const columns: Float32Array[] = [];
  for (const ch of req.features) {
    const raw = engine.raw(ws, req.sampleId, ch);
    if (!raw) throw new Error(`Channel "${ch}" is not available in "${sample.name}".`);
    const sub = new Float32Array(nEvents);
    for (let i = 0; i < nEvents; i++) sub[i] = raw[indices[i]];
    columns.push(sub);
  }

  // If the sample is a concatenated pseudo-sample (has `sample_id`), supply Int32Array sampleIds for stratified ops
  let sampleIds: Int32Array | undefined;
  let sampleNames: string[] | undefined;
  const rawSid = engine.raw(ws, req.sampleId, 'sample_id') ?? engine.raw(ws, req.sampleId, 'concat_sample_id');
  if (rawSid) {
    sampleIds = new Int32Array(nEvents);
    for (let i = 0; i < nEvents; i++) sampleIds[i] = Math.max(0, Math.round(rawSid[indices[i]]) - 1);
    sampleNames = sample.concat?.sourceSampleNames;
  }

  // Resolve logicle workspace scales snapshot if transform === 'logicle'
  const transform: TransformSpec =
    req.transform.kind === 'logicle'
      ? {
          kind: 'logicle',
          scales: Object.fromEntries(req.features.map((ch) => [ch, engine.scaleFor(ws, ch, req.sampleId)])),
        }
      : req.transform;

  const input: HighDimInput = {
    columns,
    channels: [...req.features],
    nEvents,
    ...(sampleIds ? { sampleIds } : {}),
    ...(sampleNames ? { sampleNames } : {}),
    transform,
    scaling: req.scaling,
    metric: req.metric,
  };

  const result = await runHighDimJob(req.algorithmId, input, req.params, {
    progress: req.progress,
    signal: req.signal,
    memoryBudgetBytes: req.memoryBudgetBytes,
    bypassMemoryGuard: req.bypassMemoryGuard,
    transferInput: true,
  });

  // Scatter subset output columns back onto the full sample event array (unselected events -> NaN)
  const fullEventCount = sd.ds.eventCount;
  const isFullSample = nEvents === fullEventCount && popId === 'root';
  const defId = uid('hd');
  const fullColumns: Float32Array[] = [];
  const outputs: DerivedOutput[] = [];
  const scales: Record<string, ScaleDef> = {};
  const takenNames = new Set<string>();

  for (const chOut of result.channels) {
    let outName = freeChannelName(chOut.name);
    while (takenNames.has(outName)) outName = `${outName}_2`;
    takenNames.add(outName);

    let full: Float32Array;
    if (isFullSample && chOut.values.length === fullEventCount) {
      full = chOut.values;
    } else {
      full = new Float32Array(fullEventCount);
      full.fill(NaN);
      for (let i = 0; i < nEvents; i++) full[indices[i]] = chOut.values[i];
    }
    fullColumns.push(full);
    const sc = linearScaleForOutput(full, chOut.categorical);
    scales[outName] = sc;
    const range = chOut.range ?? Math.max(1, Math.abs(sc.type === 'linear' ? sc.max - sc.min : 10));
    outputs.push({
      name: outName,
      label: chOut.label ?? outName,
      range,
      ...(chOut.unit ? { unit: chOut.unit } : {}),
      ...(chOut.categorical ? { categorical: true } : {}),
      ...(chOut.inferred ? { inferred: true } : {}),
    });
  }

  const seed = Number.isFinite(Number(req.params.seed)) ? Math.trunc(Number(req.params.seed)) : 42;
  const embedSummary =
    result.summary?.kind === 'tsne' || result.summary?.kind === 'umap' ? result.summary : null;
  const phenoSummary = result.summary?.kind === 'phenograph' ? result.summary : null;
  const nEventsComputed = embedSummary
    ? embedSummary.nEmbedded
    : phenoSummary
      ? phenoSummary.nClustered
      : nEvents;
  const inferredCount =
    embedSummary && embedSummary.nInferred > 0
      ? embedSummary.nInferred
      : phenoSummary && phenoSummary.nInferred > 0
        ? phenoSummary.nInferred
        : undefined;
  const inferredChanObj = outputs.find((o) => o.categorical && o.name.endsWith('_inferred'));

  const provenance: AnalysisProvenance = {
    runId: defId,
    algorithmId: alg.id,
    algorithmName: alg.name,
    algorithmVersion: alg.version,
    appVersion: `${APP_STAGE} / HighDim ${HIGHDIM_ENGINE_VERSION}`,
    timestamp: new Date().toISOString(),
    seed,
    params: { ...req.params },
    features: [...req.features],
    transform,
    scaling: req.scaling,
    metric: req.metric,
    sourceSampleIds: [sample.id],
    sourceSampleNames: [sample.name],
    sourcePopId: popId,
    sourcePopName: popName,
    nEventsInput: nEvents,
    nEventsComputed,
    downsampled: nEventsComputed < nEvents,
    ...(inferredCount ? { inferredCount } : {}),
    elapsedMs: result.elapsedMs,
    warnings: [...result.warnings],
  };

  // Keep summary channel names synchronized with collision-free output names
  let summary: HighDimSummary | undefined = result.summary;
  if (summary?.kind === 'downsample') {
    summary = { ...summary, flagChannel: outputs[0]?.name ?? summary.flagChannel };
  } else if (summary?.kind === 'flowsom') {
    summary = {
      ...summary,
      metaclusterChannel: outputs[0]?.name ?? summary.metaclusterChannel,
      nodeChannel: outputs[1]?.name ?? summary.nodeChannel,
    };
  } else if (summary?.kind === 'phenograph') {
    summary = { ...summary, clusterChannel: outputs[0]?.name ?? summary.clusterChannel };
  } else if (summary?.kind === 'kmeans') {
    summary = { ...summary, clusterChannel: outputs[0]?.name ?? summary.clusterChannel };
  }

  const def: HighDimDerived = {
    id: defId,
    kind: 'highdim',
    name: req.runName?.trim() || `${alg.name} (${sample.name})`,
    algorithmId: alg.id,
    outputs,
    samples: [sample.id],
    created: provenance.timestamp,
    provenance,
    summary,
    ...(inferredChanObj ? { inferredChannel: inferredChanObj.name } : {}),
  };

  engine.setComputedDerived(def.id, sample.id, fullColumns);
  upsertDerived(def, scales);

  // Automatically create a non-destructive DownSample population gate referencing downsample_flag == 1
  let createdPopId: string | undefined;
  if (req.algorithmId === 'downsample' && req.createDownsampleGate !== false && outputs[0]) {
    const flagName = outputs[0].name;
    const kept = result.summary?.kind === 'downsample' ? result.summary.keptEvents : nEvents;
    const modeLabel = result.summary?.kind === 'downsample' ? result.summary.mode : 'random';
    const popNewId = uid('pop');
    const existingCount = useStore.getState().ws.populations.length;
    const newPop: Population = {
      id: popNewId,
      name: `DownSample ${modeLabel} (${kept.toLocaleString('en-US')})`,
      parentId: popId === 'root' ? null : popId,
      gate: { type: 'range', x: flagName, min: 0.5, max: 1.5 },
      color: GATE_COLORS[existingCount % GATE_COLORS.length],
      scope: { samples: [sample.id] },
    };
    useStore.getState().update((draft) => {
      draft.populations.push(newPop);
    });
    createdPopId = popNewId;
  }

  return { def, result, createdPopId };
}

export interface CreateConcatRequest {
  sampleIds: string[];
  popId: string; // 'root' or population id
  equalN?: number;
  seed?: number;
  name?: string;
}

export interface CreateConcatOutcome {
  sampleId: string;
  summary: ConcatSummary;
  warnings: string[];
}

/**
 * Concatenate selected loaded samples (using compensated linear values and optional gating population)
 * into a new pseudo-sample in the workspace with `sample_id` and `group_id` channels and a reversible index map.
 */
export function createConcatenatedSample(req: CreateConcatRequest): CreateConcatOutcome {
  const st = useStore.getState();
  const ws = st.ws;

  // Map each sampleId to its first group index (1..G), or 0 if ungrouped
  const groupIdxBySample = new Map<string, number>();
  ws.groups.forEach((g, gi) => {
    for (const sid of g.sampleIds) {
      if (!groupIdxBySample.has(sid)) groupIdxBySample.set(sid, gi + 1);
    }
  });

  const sources: ConcatSourceSample[] = [];
  for (const sid of req.sampleIds) {
    const s = ws.samples.find((x) => x.id === sid);
    const sd = engine.samples.get(sid);
    if (!s || !sd) continue;
    const compData = engine.data(ws, sid);
    if (!compData) continue;
    const popIdx = req.popId && req.popId !== 'root' ? engine.population(ws, sid, req.popId) : undefined;
    sources.push({
      sampleId: s.id,
      sampleName: s.name,
      groupIndex: groupIdxBySample.get(s.id) ?? 0,
      channels: sd.ds.channels,
      data: compData,
      eventIndices: popIdx,
    });
  }

  const outName = req.name?.trim() || `Concat (${sources.length} samples)`;
  const { dataset, indexMap, summary, warnings } = concatenateSamples(sources, {
    equalN: req.equalN,
    seed: req.seed ?? 42,
    name: outName,
  });

  const newId = uid('smp');
  engine.addSample(newId, dataset);
  engine.setConcatMap(newId, indexMap);

  const sampleRef: SampleRef = {
    id: newId,
    name: outName,
    fileName: `${outName.replace(/[^a-zA-Z0-9._-]+/g, '_')}.fcs`,
    fileSize: dataset.eventCount * dataset.channels.length * 4,
    eventCount: dataset.eventCount,
    channels: dataset.channels.map((c) => ({
      name: c.name,
      label: c.label,
      range: c.range,
      ...(c.unit ? { unit: c.unit } : {}),
    })),
    compId: null, // values are already compensated linear
    dataSource: 'embedded',
    info: {
      Source: `Concatenated (${sources.length} samples)`,
      Population: req.popId === 'root' ? 'All Events' : (popById(ws, req.popId)?.name ?? req.popId),
      ...(req.equalN ? { EqualN: String(req.equalN) } : {}),
    },
    concat: {
      sourceSampleIds: summary.sourceSampleIds,
      sourceSampleNames: summary.sourceSampleNames,
      ...(summary.equalN ? { equalN: summary.equalN } : {}),
      ...(summary.droppedChannels.length ? { droppedChannels: summary.droppedChannels } : {}),
    },
  };

  const sidChan = dataset.channels[dataset.channels.length - 2]?.name ?? 'sample_id';
  const gidChan = dataset.channels[dataset.channels.length - 1]?.name ?? 'group_id';

  st.update((draft) => {
    draft.samples.push(sampleRef);
    draft.scales[sidChan] = { type: 'linear', min: 0.5, max: sources.length + 0.5 };
    const maxG = Math.max(1, ...sources.map((s) => s.groupIndex));
    draft.scales[gidChan] = { type: 'linear', min: -0.5, max: maxG + 0.5 };
  });
  st.setUI((u) => ({ activeSampleId: newId, dataVersion: u.dataVersion + 1 }));

  return { sampleId: newId, summary, warnings };
}

/**
 * Push a High-Dim derived definition computed on a concatenated pseudo-sample back onto every loaded
 * constituent source sample so original samples gain the derived channels directly.
 */
export function pushHighDimBackToSources(defId: string): { pushedSamples: number; skippedSamples: number } {
  const st = useStore.getState();
  const ws = st.ws;
  const def = ws.derived?.find((d): d is HighDimDerived => d.id === defId && d.kind === 'highdim');
  if (!def) throw new Error('High-dimensional analysis definition not found.');

  const targetSamples = def.samples ?? [];
  let concatSampleId: string | null = null;
  for (const sid of targetSamples) {
    if (engine.getConcatMap(sid)) {
      concatSampleId = sid;
      break;
    }
  }
  if (!concatSampleId) {
    throw new Error('This analysis was not run on an active concatenated sample with an index map.');
  }

  const indexMap = engine.getConcatMap(concatSampleId)!;
  const concatOuts = engine.getComputedDerived(def.id, concatSampleId);
  if (!concatOuts) throw new Error('Computed channel buffers are not loaded in memory.');

  const sourceEventCounts = new Map<string, number>();
  let skippedSamples = 0;
  for (const srcId of indexMap.sourceSampleIds) {
    const sd = engine.samples.get(srcId);
    if (sd) sourceEventCounts.set(srcId, sd.ds.eventCount);
    else skippedSamples++;
  }

  const pushed = pushBackDerivedToSources(concatOuts, indexMap, sourceEventCounts);
  const newSampleIds = new Set(def.samples ?? []);
  for (const [srcId, cols] of pushed) {
    engine.setComputedDerived(def.id, srcId, cols);
    newSampleIds.add(srcId);
  }

  st.update((draft) => {
    const target = draft.derived?.find((d) => d.id === def.id);
    if (target) target.samples = [...newSampleIds];
  });
  st.setUI((u) => ({ dataVersion: u.dataVersion + 1 }));

  return { pushedSamples: pushed.size, skippedSamples };
}

/**
 * Extend an existing t-SNE or UMAP embedding computed on a gated / downsampled subset
 * to all remaining events in its sample via k=5 nearest-neighbour coordinate interpolation.
 * Adds (or updates) a companion `*_inferred` flag channel (0 = directly computed, 1 = inferred).
 */
export function inferEmbeddingToAllEvents(defId: string, k = 5): { nComputed: number; nInferred: number } {
  const st = useStore.getState();
  const ws = st.ws;
  const def = ws.derived?.find((d): d is HighDimDerived => d.id === defId && d.kind === 'highdim');
  if (!def || (def.summary?.kind !== 'tsne' && def.summary?.kind !== 'umap')) {
    throw new Error('Only t-SNE and UMAP embeddings support nearest-neighbour coordinate inference.');
  }
  const sampleId = def.samples?.[0];
  if (!sampleId) throw new Error('Embedding has no target sample.');
  const sd = engine.samples.get(sampleId);
  const existingCols = engine.getComputedDerived(def.id, sampleId);
  if (!sd || !existingCols) throw new Error('Sample or embedding buffers are not loaded in memory.');

  const dims = def.summary.dims;
  if (existingCols.length < dims) throw new Error('Embedding coordinate buffers are incomplete.');
  const nTotal = sd.ds.eventCount;

  // Identify already-computed events (finite coords and not already flagged as inferred)
  const existingInfIdx = def.inferredChannel
    ? def.outputs.findIndex((o) => o.name === def.inferredChannel)
    : -1;
  const prevInf = existingInfIdx >= 0 ? existingCols[existingInfIdx] : null;
  const refIdxList: number[] = [];
  for (let i = 0; i < nTotal; i++) {
    let finite = true;
    for (let d = 0; d < dims; d++) {
      if (!Number.isFinite(existingCols[d][i])) {
        finite = false;
        break;
      }
    }
    if (finite && (!prevInf || prevInf[i] < 0.5)) refIdxList.push(i);
  }
  if (refIdxList.length === 0) throw new Error('No directly computed reference events found.');
  if (refIdxList.length === nTotal) return { nComputed: nTotal, nInferred: 0 };

  // Prepare full feature matrix with the exact same transform & scaling recorded in provenance
  const features = def.provenance.features;
  const columns: Float32Array[] = [];
  for (const ch of features) {
    const raw = engine.raw(ws, sampleId, ch);
    if (!raw) throw new Error(`Feature channel "${ch}" is missing from sample.`);
    columns.push(raw);
  }
  const prepared = prepareMatrix(
    columns,
    features,
    def.provenance.transform,
    def.provenance.scaling,
  );

  const refIndices = Int32Array.from(refIdxList);
  const refEmbedding = new Float32Array(refIndices.length * dims);
  for (let r = 0; r < refIndices.length; r++) {
    const idx = refIndices[r];
    for (let d = 0; d < dims; d++) refEmbedding[r * dims + d] = existingCols[d][idx];
  }

  const inf = inferUnembeddedByKnn(prepared.data, nTotal, features.length, refIndices, refEmbedding, dims, {
    k,
    metric: def.provenance.metric,
    seed: def.provenance.seed,
  });

  const nextCols = [...inf.fullCoords];
  const nextOutputs: DerivedOutput[] = def.outputs.slice(0, dims).map((o) => ({ ...o, inferred: true }));
  const scales: Record<string, ScaleDef> = {};
  for (let d = 0; d < dims; d++) {
    scales[nextOutputs[d].name] = linearScaleForOutput(nextCols[d], false);
  }

  const infName = def.inferredChannel ?? freeChannelName(`${def.outputs[0].name.replace(/\d+$/, '')}_inferred`);
  nextCols.push(inf.inferredFlag);
  nextOutputs.push({
    name: infName,
    label: `${def.provenance.algorithmName} Inferred (0=computed, 1=inferred)`,
    range: 2,
    categorical: true,
  });
  scales[infName] = linearScaleForOutput(inf.inferredFlag, true);

  const nextSummary = { ...def.summary, nEmbedded: refIndices.length, nInferred: inf.nInferred };
  const nextDef: HighDimDerived = {
    ...def,
    outputs: nextOutputs,
    inferredChannel: infName,
    summary: nextSummary,
    provenance: {
      ...def.provenance,
      nEventsInput: nTotal,
      nEventsComputed: refIndices.length,
      downsampled: true,
      inferredCount: inf.nInferred,
    },
  };

  engine.setComputedDerived(def.id, sampleId, nextCols);
  upsertDerived(nextDef, scales);
  return { nComputed: refIndices.length, nInferred: inf.nInferred };
}

/**
 * Extend a clustering run (FlowSOM, k-means, or PhenoGraph) computed on a gated / downsampled subset
 * to all remaining events in its sample:
 * - FlowSOM: exact BMU codebook assignment
 * - k-means: exact nearest centroid assignment
 * - PhenoGraph: k=5 nearest-neighbour majority vote
 * Emits a companion `*_inferred` flag channel (0 = original subset, 1 = extended/inferred).
 */
export function extendClusteringToAllEvents(defId: string): { nComputed: number; nInferred: number } {
  const st = useStore.getState();
  const ws = st.ws;
  const def = ws.derived?.find((d): d is HighDimDerived => d.id === defId && d.kind === 'highdim');
  if (
    !def ||
    (def.summary?.kind !== 'flowsom' && def.summary?.kind !== 'phenograph' && def.summary?.kind !== 'kmeans')
  ) {
    throw new Error('Only FlowSOM, PhenoGraph, and k-means runs support extending cluster labels.');
  }
  const sampleId = def.samples?.[0];
  if (!sampleId) throw new Error('Clustering run has no target sample.');
  const sd = engine.samples.get(sampleId);
  const existingCols = engine.getComputedDerived(def.id, sampleId);
  if (!sd || !existingCols || !existingCols[0]) throw new Error('Sample or clustering buffers are not loaded.');

  const nTotal = sd.ds.eventCount;
  const existingInfIdx = def.inferredChannel
    ? def.outputs.findIndex((o) => o.name === def.inferredChannel)
    : -1;
  const prevInf = existingInfIdx >= 0 ? existingCols[existingInfIdx] : null;
  const refIdxList: number[] = [];
  for (let i = 0; i < nTotal; i++) {
    if (Number.isFinite(existingCols[0][i]) && (!prevInf || prevInf[i] < 0.5)) refIdxList.push(i);
  }
  if (refIdxList.length === 0) throw new Error('No directly clustered reference events found.');
  if (refIdxList.length === nTotal) return { nComputed: nTotal, nInferred: 0 };

  const features = def.provenance.features;
  const rawCols: Float32Array[] = [];
  for (const ch of features) {
    const raw = engine.raw(ws, sampleId, ch);
    if (!raw) throw new Error(`Feature channel "${ch}" is missing from sample.`);
    rawCols.push(raw);
  }
  const prepared = prepareMatrix(rawCols, features, def.provenance.transform, def.provenance.scaling);

  // Sample IDs for concatenated samples
  let sampleIds: Int32Array | undefined;
  const sample = ws.samples.find((s) => s.id === sampleId);
  const rawSid = engine.raw(ws, sampleId, 'sample_id') ?? engine.raw(ws, sampleId, 'concat_sample_id');
  if (rawSid) {
    sampleIds = new Int32Array(nTotal);
    for (let i = 0; i < nTotal; i++) sampleIds[i] = Math.max(0, Math.round(rawSid[i]) - 1);
  }
  const sampleNames = sample?.concat?.sourceSampleNames;

  const isRef = new Uint8Array(nTotal);
  for (const idx of refIdxList) isRef[idx] = 1;
  const inferredFlag = new Float32Array(nTotal);
  let nInferred = 0;
  for (let i = 0; i < nTotal; i++) {
    if (!isRef[i]) {
      inferredFlag[i] = 1;
      nInferred++;
    }
  }

  let nextCols: Float32Array[];
  let nextOutputs: DerivedOutput[];
  let nextSummary: HighDimSummary;
  const basePrefix = def.outputs[0].name.replace(/_(?:metacluster|cluster|node)$/, '');
  const infName = def.inferredChannel ?? freeChannelName(`${basePrefix}_inferred`);

  if (def.summary.kind === 'flowsom') {
    const mapped = assignToFlowSomCodebook(
      prepared.data,
      nTotal,
      features.length,
      def.summary.codebook,
      def.summary.nodeMetacluster,
    );
    // Preserve exact original labels on reference events
    for (const idx of refIdxList) {
      mapped.metaclusters[idx] = existingCols[0][idx];
      if (existingCols[1]) mapped.nodes[idx] = existingCols[1][idx];
    }
    const clusters = computeClusterTable(
      prepared.data,
      nTotal,
      features.length,
      mapped.metaclusters,
      def.summary.nMetaclusters,
      'Metacluster',
      sampleIds,
      sampleNames,
    );
    nextCols = [mapped.metaclusters, mapped.nodes, inferredFlag];
    nextOutputs = [
      { ...def.outputs[0], inferred: true },
      { ...def.outputs[1], inferred: true },
      { name: infName, label: 'FlowSOM Inferred (0=trained, 1=mapped)', range: 2, categorical: true },
    ];
    nextSummary = { ...def.summary, clusters, inferredCount: nInferred };
  } else if (def.summary.kind === 'kmeans') {
    const mapped = assignToNearestCentroid(prepared.data, nTotal, features.length, def.summary.centroids);
    for (const idx of refIdxList) mapped[idx] = existingCols[0][idx];
    const clusters = computeClusterTable(
      prepared.data,
      nTotal,
      features.length,
      mapped,
      def.summary.k,
      'Cluster',
      sampleIds,
      sampleNames,
    );
    nextCols = [mapped, inferredFlag];
    nextOutputs = [
      { ...def.outputs[0], inferred: true },
      { name: infName, label: 'k-means Inferred (0=clustered, 1=assigned)', range: 2, categorical: true },
    ];
    nextSummary = { ...def.summary, clusters, inferredCount: nInferred };
  } else {
    const refIndices = Int32Array.from(refIdxList);
    const refLabels = new Int32Array(refIndices.length);
    for (let r = 0; r < refIndices.length; r++) refLabels[r] = Math.round(existingCols[0][refIndices[r]]);
    const inf = inferLabelsByKnnVote(prepared.data, nTotal, features.length, refIndices, refLabels, {
      k: 5,
      metric: def.provenance.metric,
      seed: def.provenance.seed,
    });
    const fullCol = new Float32Array(nTotal);
    for (let i = 0; i < nTotal; i++) fullCol[i] = inf.fullLabels[i];
    const clusters = computeClusterTable(
      prepared.data,
      nTotal,
      features.length,
      fullCol,
      def.summary.nClusters,
      'Cluster',
      sampleIds,
      sampleNames,
    );
    nextCols = [fullCol, inf.inferredFlag];
    nextOutputs = [
      { ...def.outputs[0], inferred: true },
      { name: infName, label: 'PhenoGraph Inferred (0=clustered, 1=kNN vote)', range: 2, categorical: true },
    ];
    nextSummary = { ...def.summary, clusters, nClustered: refIndices.length, nInferred: inf.nInferred };
  }

  const scales: Record<string, ScaleDef> = {};
  nextOutputs.forEach((o, idx) => {
    scales[o.name] = linearScaleForOutput(nextCols[idx], o.categorical);
  });

  const nextDef: HighDimDerived = {
    ...def,
    outputs: nextOutputs,
    inferredChannel: infName,
    summary: nextSummary,
    provenance: {
      ...def.provenance,
      nEventsInput: nTotal,
      nEventsComputed: refIdxList.length,
      downsampled: true,
      inferredCount: nInferred,
    },
  };
  engine.setComputedDerived(def.id, sampleId, nextCols);
  upsertDerived(nextDef, scales);
  return { nComputed: refIdxList.length, nInferred };
}

/**
 * Create a standard FlowState population gate selecting a single cluster/metacluster ID
 * (range gate `[clusterId - 0.5, clusterId + 0.5)` on the derived cluster channel).
 */
export function createGateFromCluster(
  defId: string,
  clusterId: number,
  label?: string,
  channelOverride?: string,
): string {
  const st = useStore.getState();
  const ws = st.ws;
  const def = ws.derived?.find((d): d is HighDimDerived => d.id === defId && d.kind === 'highdim');
  if (!def || !def.outputs[0]) throw new Error('Clustering definition not found.');
  const channelName =
    channelOverride ??
    (def.summary?.kind === 'flowsom'
      ? def.summary.metaclusterChannel
      : def.summary?.kind === 'phenograph' || def.summary?.kind === 'kmeans'
        ? def.summary.clusterChannel
        : def.outputs[0].name);

  const popId = uid('pop');
  const existingCount = ws.populations.length;
  const parentId =
    def.provenance.inferredCount || def.provenance.sourcePopId === 'root'
      ? null
      : def.provenance.sourcePopId;
  const newPop: Population = {
    id: popId,
    name: label ?? `${channelName} #${clusterId}`,
    parentId,
    gate: { type: 'range', x: channelName, min: clusterId - 0.5, max: clusterId + 0.5 },
    color: GATE_COLORS[(clusterId - 1 + existingCount) % GATE_COLORS.length],
    ...(def.samples?.length ? { scope: { samples: [...def.samples] } } : {}),
  };
  st.update((draft) => {
    draft.populations.push(newPop);
  });
  return popId;
}

/**
 * Create a standard FlowState range gate `[value - 0.5, value + 0.5)` on any discrete/categorical
 * channel (cluster ID, SOM node, sample_id, group_id) scoped to `sampleId`.
 */
export function createGateForCategory(
  sampleId: string,
  channelName: string,
  value: number,
  label?: string,
  parentPopId = 'root',
): string {
  const st = useStore.getState();
  const ws = st.ws;
  const popId = uid('pop');
  const existingCount = ws.populations.length;
  const newPop: Population = {
    id: popId,
    name: label ?? `${channelName} #${value}`,
    parentId: parentPopId === 'root' ? null : parentPopId,
    gate: { type: 'range', x: channelName, min: value - 0.5, max: value + 0.5 },
    color: GATE_COLORS[(Math.abs(Math.round(value)) + existingCount) % GATE_COLORS.length],
    scope: { samples: [sampleId] },
  };
  st.update((draft) => {
    draft.populations.push(newPop);
  });
  return popId;
}

/** Add a 2D pseudocolor plot of two derived channels (e.g. PC1 vs PC2) to the active worksheet. */
export function addHighDimPlotToSheet(xChannel: string, yChannel: string, popId = 'root', sampleId?: string): void {
  const st = useStore.getState();
  const ws = st.ws;
  const sheet = ws.worksheets.find((w) => w.id === st.ui.activeSheetId) ?? ws.worksheets[0];
  if (!sheet) return;
  const { w: W, h: H } = defaultPlotSize();
  const { x, y } = findFreeSlot(sheet, W, H);
  const item = newPlotItem('pseudo', xChannel, yChannel, x, y, W, H, popId || 'root');
  if (sampleId && item.layers[0]) item.layers[0].sample = sampleId;
  addItems(sheet.id, [item]);
  st.setUI({ view: 'sheet', activeSheetId: sheet.id, selectedItemIds: [item.id] });
}
