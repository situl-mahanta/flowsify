// SPDX-License-Identifier: AGPL-3.0-only
// Phase (5) end-to-end integration, provenance, persistence (.f32 / .flowstate.zip / workspace JSON /
// template), memory-guard, AbortSignal cancellation, and plugin-registry extensibility tests.
import { describe, expect, it } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { HighDimDerived } from '../src/core/derived';
import { Engine } from '../src/core/engine';
import { parseFcs, writeFcs, type FcsChannel, type FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, type Workspace } from '../src/core/model';
import { repairWorkspace } from '../src/core/repair';
import { decodeDerivedBuffers, encodeDerivedBuffers } from '../src/highdim/binary';
import { concatenateSamples, pushBackDerivedToSources } from '../src/highdim/concat';
import { downsampleAlgorithm } from '../src/highdim/downsample';
import { flowsomAlgorithm } from '../src/highdim/flowsom';
import { kmeansAlgorithm } from '../src/highdim/kmeans';
import { pcaAlgorithm } from '../src/highdim/pca';
import { phenographAlgorithm } from '../src/highdim/phenograph';
import {
  buildProvenanceJson,
  formatMethodsText,
  formatWorkspaceMethodsReport,
} from '../src/highdim/provenance';
import {
  getHighDimAlgorithm,
  listHighDimAlgorithms,
  registerHighDimAlgorithm,
} from '../src/highdim/registry';
import { createRng } from '../src/highdim/rng';
import {
  buildClusterHeatmapData,
  compareClusterAbundance,
  formatHeatmapCsv,
} from '../src/highdim/stats';
import { TSNE_QUANTITATIVE_DISCLAIMER, tsneAlgorithm } from '../src/highdim/tsne';
import {
  checkMemoryBudget,
  DEFAULT_MEMORY_BUDGET_BYTES,
  type AnalysisProvenance,
  type HighDimAlgorithm,
  type HighDimInput,
} from '../src/highdim/types';
import { umapAlgorithm } from '../src/highdim/umap';
import {
  parseWorkspace,
  populationCsv,
  serializeWorkspace,
  templateWorkspace,
  workspaceRepairNotes,
} from '../src/io/files';

const MARKERS = ['CD3', 'CD4', 'CD8', 'CD19', 'CD56', 'HLADR'] as const;

function makeSample(
  id: string,
  name: string,
  nEvents: number,
  weights: [number, number, number],
  seed: number,
): { ds: FcsDataset; id: string; name: string } {
  const rng = createRng(seed);
  const gauss = () => {
    const u1 = Math.max(1e-12, rng.next());
    const u2 = rng.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const centers = [
    // Pop 1: CD4+ T cells (CD3 hi, CD4 hi)
    [4500, 4200, 120, 100, 110, 150],
    // Pop 2: CD8+ T cells (CD3 hi, CD8 hi)
    [4400, 140, 4800, 110, 130, 160],
    // Pop 3: Activated B cells (CD19 hi, HLADR hi)
    [130, 120, 110, 5000, 140, 4600],
  ];
  const channels: FcsChannel[] = [
    { index: 1, name: 'FSC-A', label: 'FSC-A', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'lin' },
    ...MARKERS.map((m, idx) => ({
      index: idx + 2,
      name: `${m}-A`,
      label: m,
      range: 262144,
      bits: 32,
      logDecades: 0,
      logOffset: 0,
      gain: 1,
      displayHint: 'log' as const,
    })),
  ];
  const data = channels.map(() => new Float32Array(nEvents));
  const c0 = weights[0];
  const c1 = weights[0] + weights[1];
  for (let i = 0; i < nEvents; i++) {
    const r = rng.next();
    const pop = r < c0 ? 0 : r < c1 ? 1 : 2;
    data[0][i] = 80000 + gauss() * 8000;
    for (let j = 0; j < MARKERS.length; j++) {
      data[j + 1][i] = Math.max(0, centers[pop][j] + gauss() * 250);
    }
  }
  const ds: FcsDataset = {
    version: 'FCS3.1',
    channels,
    data,
    eventCount: nEvents,
    keywords: { $TOT: String(nEvents), $PAR: String(channels.length), $FIL: `${name}.fcs` },
    warnings: [],
  };
  return { ds, id, name };
}

function makeInput(
  ds: FcsDataset,
  featureNames: string[],
  scaling: HighDimInput['scaling'],
  opts: {
    sampleIds?: Int32Array;
    sampleNames?: string[];
  } = {},
): HighDimInput {
  const columns = featureNames.map((fn) => {
    const idx = ds.channels.findIndex((c) => c.name === fn);
    return ds.data[idx];
  });
  return {
    nEvents: ds.eventCount,
    columns,
    channels: featureNames,
    transform: { kind: 'arcsinh', defaultCofactor: 150 },
    scaling,
    metric: 'euclidean',
    sampleIds: opts.sampleIds,
    sampleNames: opts.sampleNames,
  };
}

function makeProvenance(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  alg: HighDimAlgorithm<any>,
  features: string[],
  overrides: Partial<AnalysisProvenance> = {},
): AnalysisProvenance {
  return {
    runId: `run_${alg.id}_1`,
    algorithmId: alg.id,
    algorithmName: alg.name,
    algorithmVersion: alg.version,
    appVersion: '1.0.0',
    timestamp: '2026-11-21T12:00:00.000Z',
    seed: 42,
    features,
    transform: { kind: 'arcsinh', defaultCofactor: 150 },
    scaling: 'zscore',
    metric: 'euclidean',
    params: { ...alg.defaultParams },
    sourceSampleIds: ['concat_1'],
    sourceSampleNames: ['Concat_Cohort'],
    sourcePopId: 'root',
    sourcePopName: 'All Events',
    nEventsInput: 600,
    nEventsComputed: 600,
    downsampled: false,
    inferredCount: 0,
    warnings: [],
    ...overrides,
  };
}

const NO_ABORT = new AbortController().signal;

describe('Phase 5 — Full Multi-Sample End-to-End Pipeline, Persistence & Provenance', () => {
  it('runs Concatenate -> DownSample -> PCA -> UMAP -> FlowSOM -> PhenoGraph -> Push-Back -> Differential Abundance -> Heatmap -> FCS/CSV export', async () => {
    // 1. 4 samples: 2 Control (CD4-rich), 2 Stimulated (B-cell-expanded)
    const samples = [
      makeSample('ctrl1', 'Control_1', 200, [0.65, 0.25, 0.1], 101),
      makeSample('ctrl2', 'Control_2', 200, [0.62, 0.28, 0.1], 102),
      makeSample('stim1', 'Stimulated_1', 200, [0.2, 0.2, 0.6], 201),
      makeSample('stim2', 'Stimulated_2', 200, [0.18, 0.22, 0.6], 202),
    ];

    // 2. Concatenate with equalN=150 per sample (600 total events)
    const concat = concatenateSamples(
      samples.map((s, idx) => ({
        sampleId: s.id,
        sampleName: s.name,
        groupIndex: idx < 2 ? 1 : 2,
        channels: s.ds.channels,
        data: s.ds.data,
      })),
      { equalN: 150, seed: 42, name: 'Concat_Cohort' },
    );
    expect(concat.dataset.eventCount).toBe(600);
    expect(concat.summary.perSampleCounts).toEqual([150, 150, 150, 150]);
    expect(concat.indexMap.sourceSampleIds).toEqual(['ctrl1', 'ctrl2', 'stim1', 'stim2']);

    const features = MARKERS.map((m) => `${m}-A`);

    // 3. Non-destructive density DownSample (600 -> 300)
    const dsRes = await downsampleAlgorithm.run(
      makeInput(concat.dataset, features, 'none'),
      { ...downsampleAlgorithm.defaultParams, mode: 'density', targetCount: 300, k: 8, seed: 42 },
      () => {},
      NO_ABORT,
    );
    expect(dsRes.summary?.kind).toBe('downsample');
    const keptFlag = dsRes.channels[0].values;
    let keptCount = 0;
    for (let i = 0; i < keptFlag.length; i++) if (keptFlag[i] === 1) keptCount++;
    expect(keptCount).toBeGreaterThan(200);
    expect(keptCount).toBeLessThanOrEqual(400);

    // 4. PCA on all 600 events
    const pcaRes = await pcaAlgorithm.run(
      makeInput(concat.dataset, features, 'zscore'),
      { ...pcaAlgorithm.defaultParams, nComponents: 3, seed: 42 },
      () => {},
      NO_ABORT,
    );
    expect(pcaRes.summary?.kind).toBe('pca');
    expect(pcaRes.channels).toHaveLength(3);

    // 5. UMAP embedding 300 events and inferring remaining 300 via k=5 inverse-distance NN
    const umapRes = await umapAlgorithm.run(
      makeInput(concat.dataset, features, 'zscore'),
      {
        ...umapAlgorithm.defaultParams,
        nNeighbors: 10,
        epochs: 60,
        dims: 2,
        init: 'pca',
        maxEvents: 300,
        inferUnembedded: true,
        seed: 42,
      },
      () => {},
      NO_ABORT,
    );
    expect(umapRes.summary?.kind).toBe('umap');
    if (umapRes.summary?.kind === 'umap') {
      expect(umapRes.summary.nEmbedded).toBe(300);
      expect(umapRes.summary.nInferred).toBe(300);
    }
    expect(umapRes.channels[0].values.every((v) => Number.isFinite(v))).toBe(true);

    // 6. FlowSOM with per-sample tracking (k=3 metaclusters)
    const somRes = await flowsomAlgorithm.run(
      makeInput(concat.dataset, features, 'minmax', {
        sampleIds: concat.indexMap.sampleIdx,
        sampleNames: concat.indexMap.sourceSampleNames,
      }),
      {
        ...flowsomAlgorithm.defaultParams,
        gridX: 4,
        gridY: 4,
        rlen: 5,
        nMetaclusters: 3,
        consensusRuns: 8,
        seed: 42,
      },
      () => {},
      NO_ABORT,
    );
    expect(somRes.summary?.kind).toBe('flowsom');
    if (somRes.summary?.kind !== 'flowsom') throw new Error('expected flowsom summary');
    expect(somRes.summary.clusters).toHaveLength(3);
    expect(somRes.summary.clusters[0].perSamplePcts?.length).toBe(4);

    // 7. PhenoGraph on same data
    const pgRes = await phenographAlgorithm.run(
      makeInput(concat.dataset, features, 'zscore', {
        sampleIds: concat.indexMap.sampleIdx,
        sampleNames: concat.indexMap.sourceSampleNames,
      }),
      { ...phenographAlgorithm.defaultParams, k: 12, resolution: 1.0, seed: 42 },
      () => {},
      NO_ABORT,
    );
    expect(pgRes.summary?.kind).toBe('phenograph');
    if (pgRes.summary?.kind === 'phenograph') {
      expect(pgRes.summary.nClusters).toBeGreaterThanOrEqual(2);
      expect(pgRes.summary.modularity).toBeGreaterThan(0.3);
    }

    // 8. Push back UMAP1/2 + FlowSOM_metacluster to the 4 original 200-event samples
    const sourceCounts = new Map(samples.map((s) => [s.id, s.ds.eventCount]));
    const pushed = pushBackDerivedToSources(
      [umapRes.channels[0].values, umapRes.channels[1].values, somRes.channels[0].values],
      concat.indexMap,
      sourceCounts,
    );
    for (const s of samples) {
      const cols = pushed.get(s.id)!;
      expect(cols).toHaveLength(3);
      expect(cols[0].length).toBe(200);
      let finite = 0;
      let nan = 0;
      for (let i = 0; i < 200; i++) {
        if (Number.isFinite(cols[0][i])) finite++;
        else nan++;
      }
      // Exactly 150 included by equalN=150, 50 excluded -> NaN (never fabricated)
      expect(finite).toBe(150);
      expect(nan).toBe(50);
    }

    // 9. Differential abundance comparison (Control vs Stimulated)
    const abRows = compareClusterAbundance(
      somRes.summary.clusters.map((c) => ({
        id: c.id,
        label: c.label,
        perSamplePcts: c.perSamplePcts!,
      })),
      [0, 1],
      [2, 3],
    );
    expect(abRows).toHaveLength(3);
    // At least one cluster has a large positive or negative log2Fc (> 1.5) between Control and Stimulated
    expect(abRows.some((r) => Math.abs(r.log2Fc) > 1.5)).toBe(true);

    // 10. Dual-dendrogram expression heatmap & CSV export
    const hm = buildClusterHeatmapData(somRes.summary.clusters, somRes.summary.channels, {
      normMode: 'zscore',
      clusterRows: true,
      clusterCols: true,
    });
    expect(hm.rowOrder).toHaveLength(3);
    expect(hm.colOrder).toHaveLength(6);
    const hmCsv = formatHeatmapCsv(somRes.summary.clusters, somRes.summary.channels, hm);
    expect(hmCsv.split('\n').length).toBe(4); // header + 3 clusters

    // 11. Engine integration + FCS 3.1 & CSV export with derived parameters
    const eng = new Engine();
    const ws = emptyWorkspace();
    ws.samples.push({
      id: 'concat_1',
      name: 'Concat_Cohort',
      fileName: 'Concat_Cohort.fcs',
      fileSize: 0,
      compId: null,
      eventCount: concat.dataset.eventCount,
      channels: concat.dataset.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })),
      concat: {
        sourceSampleIds: concat.summary.sourceSampleIds,
        sourceSampleNames: concat.summary.sourceSampleNames,
        equalN: 150,
      },
    });
    eng.addSample('concat_1', concat.dataset);

    const umapDef: HighDimDerived = {
      id: 'hd_umap',
      kind: 'highdim',
      name: 'UMAP (2D)',
      algorithmId: 'umap',
      samples: ['concat_1'],
      outputs: umapRes.channels.map((o) => ({
        name: o.name,
        label: o.label,
        range: o.range ?? 100,
        categorical: o.categorical,
        inferred: o.inferred,
      })),
      inferredChannel: 'UMAP_inferred',
      provenance: makeProvenance(umapAlgorithm, features, {
        nEventsComputed: 300,
        inferredCount: 300,
      }),
      summary: umapRes.summary,
    };
    const somDef: HighDimDerived = {
      id: 'hd_som',
      kind: 'highdim',
      name: 'FlowSOM (4x4 -> 3)',
      algorithmId: 'flowsom',
      samples: ['concat_1'],
      outputs: somRes.channels.map((o) => ({
        name: o.name,
        label: o.label,
        range: o.range ?? 10,
        categorical: o.categorical,
      })),
      provenance: makeProvenance(flowsomAlgorithm, features, { scaling: 'minmax' }),
      summary: somRes.summary,
    };
    ws.derived = [umapDef, somDef];
    eng.setComputedDerived(
      umapDef.id,
      'concat_1',
      umapRes.channels.map((o) => o.values),
    );
    eng.setComputedDerived(
      somDef.id,
      'concat_1',
      somRes.channels.map((o) => o.values),
    );

    const cols = eng.columns(ws, 'concat_1')!;
    expect(cols.names).toContain('UMAP1');
    expect(cols.names).toContain('UMAP2');
    expect(cols.names).toContain('FlowSOM_metacluster');

    // Write & re-parse FCS 3.1 containing the derived parameters
    const fcsBytes = writeFcs({
      channels: cols.names.map((n, k) => ({ name: n, label: cols.labels[k], range: cols.ranges[k] })),
      data: cols.data,
      keywords: { $FIL: 'Concat_Derived.fcs' },
    });
    const reparsed = parseFcs(fcsBytes.buffer.slice(fcsBytes.byteOffset, fcsBytes.byteOffset + fcsBytes.byteLength));
    expect(reparsed.eventCount).toBe(600);
    expect(reparsed.channels.map((c) => c.name)).toContain('UMAP1');
    expect(reparsed.channels.map((c) => c.name)).toContain('FlowSOM_metacluster');

    // CSV export includes derived headers and 600 rows
    const csv = populationCsv(
      cols.names.map((n, k) => ({ name: n, label: cols.labels[k] })),
      cols.data,
    );
    const csvLines = csv.split('\n');
    expect(csvLines.length).toBe(601);
    expect(csvLines[0]).toContain('UMAP1');
    expect(csvLines[0]).toContain('FlowSOM_metacluster');
  });

  it('round-trips binary FSHD buffers (including NaN and unaligned views) and full .flowstate.zip bundle contents', () => {
    const col0 = new Float32Array([1.25, -3.5, NaN, 0, 1e6, -1e-5]);
    const col1 = new Float32Array([1, 2, 3, 1, 2, NaN]);
    const encoded = encodeDerivedBuffers([col0, col1]);

    // Standard aligned decode
    const dec1 = decodeDerivedBuffers(encoded)!;
    expect(dec1).not.toBeNull();
    expect(dec1).toHaveLength(2);
    for (let i = 0; i < col0.length; i++) {
      if (Number.isNaN(col0[i])) expect(Number.isNaN(dec1[0][i])).toBe(true);
      else expect(dec1[0][i]).toBe(col0[i]);
      if (Number.isNaN(col1[i])) expect(Number.isNaN(dec1[1][i])).toBe(true);
      else expect(dec1[1][i]).toBe(col1[i]);
    }

    // Deliberately non-4-byte-aligned Uint8Array subarray (offset +1)
    const padded = new Uint8Array(encoded.byteLength + 3);
    padded.set(encoded, 1);
    const unaligned = padded.subarray(1, 1 + encoded.byteLength);
    expect(unaligned.byteOffset & 3).toBe(1);
    const dec2 = decodeDerivedBuffers(unaligned)!;
    expect(dec2).not.toBeNull();
    expect(dec2[0][0]).toBe(1.25);
    expect(Number.isNaN(dec2[0][2])).toBe(true);
    expect(dec2[1][4]).toBe(2);

    // Corrupted / truncated buffers return null safely
    expect(decodeDerivedBuffers(new Uint8Array(4))).toBeNull();
    const badMagic = encoded.slice();
    badMagic[0] = 0x00;
    expect(decodeDerivedBuffers(badMagic)).toBeNull();

    // Simulated .flowstate.zip round-trip with workspace JSON + derived/*.f32 + highdim/METHODS.txt
    const ws = emptyWorkspace();
    ws.name = 'Bundle_Test';
    ws.samples.push({
      id: 's1',
      name: 'Sample_A',
      fileName: 'Sample_A.fcs',
      fileSize: 0,
      compId: null,
      eventCount: 6,
      channels: [{ name: 'CD3-A', label: 'CD3', range: 262144 }],
    });
    const hd: HighDimDerived = {
      id: 'hd_1',
      kind: 'highdim',
      name: 't-SNE (2D)',
      algorithmId: 'tsne',
      samples: ['s1'],
      outputs: [
        { name: 'tSNE1', label: 'tSNE1', range: 100 },
        { name: 'tSNE2', label: 'tSNE2', range: 100 },
      ],
      provenance: makeProvenance(tsneAlgorithm, ['CD3-A', 'CD4-A', 'CD8-A'], {
        sourceSampleIds: ['s1'],
        sourceSampleNames: ['Sample_A'],
        nEventsInput: 6,
        nEventsComputed: 6,
      }),
    };
    ws.derived = [hd];

    const zipped = zipSync({
      'workspace.flowstate.json': strToU8(serializeWorkspace(ws)),
      'derived/hd_1/s1.f32': encoded,
      'highdim/METHODS.txt': strToU8(formatWorkspaceMethodsReport(ws)),
    });
    const unzipped = unzipSync(zipped);
    const parsedWs = parseWorkspace(strFromU8(unzipped['workspace.flowstate.json']));
    expect(workspaceRepairNotes(parsedWs)).toEqual([]);
    expect(parsedWs.derived).toHaveLength(1);
    expect(parsedWs.derived![0].kind).toBe('highdim');

    const restoredCols = decodeDerivedBuffers(unzipped['derived/hd_1/s1.f32'])!;
    expect(restoredCols[0][1]).toBe(-3.5);
    const methodsFile = strFromU8(unzipped['highdim/METHODS.txt']);
    expect(methodsFile).toContain('Bundle_Test');
    expect(methodsFile).toContain('t-SNE');
    expect(methodsFile).toContain('not quantitative');
  });

  it('strips highdim defs in templateWorkspace while preserving non-highdim derived defs and repairing damaged workspaces cleanly', () => {
    const ws = emptyWorkspace();
    ws.name = 'Template_Source';
    ws.samples.push({
      id: 's1',
      name: 'Sample_1',
      fileName: 's1.fcs',
      fileSize: 0,
      compId: null,
      eventCount: 100,
      channels: [{ name: 'FITC-A', label: 'CD3', range: 262144 }],
    });
    ws.derived = [
      {
        id: 'mesf_1',
        kind: 'mesf',
        name: 'FITC MESF',
        channel: 'FITC-A',
        unit: 'MESF',
        fit: { method: 'log', slope: 1.0, intercept: 2.5, r2: 0.999 },
        outputs: [{ name: 'FITC_MESF', label: 'CD3 MESF', range: 1e6, unit: 'MESF' }],
      },
      {
        id: 'hd_pca',
        kind: 'highdim',
        name: 'PCA',
        algorithmId: 'pca',
        samples: ['s1'],
        outputs: [{ name: 'PC1', label: 'PC1', range: 10 }],
        provenance: makeProvenance(pcaAlgorithm, ['FITC-A']),
      },
    ];

    const tpl = templateWorkspace(ws);
    expect(tpl.samples).toHaveLength(0);
    expect(tpl.derived).toHaveLength(1);
    expect(tpl.derived![0].kind).toBe('mesf');

    // Repair preserves valid HighDimDerived and drops malformed ones
    const broken: Record<string, unknown> = JSON.parse(serializeWorkspace(ws));
    (broken.derived as unknown[]).push({ id: 'hd_bad', kind: 'highdim', outputs: [{ name: 'X', range: 10 }] });
    const repaired = repairWorkspace(broken);
    expect(repaired.ws.derived?.some((d) => d.id === 'hd_pca')).toBe(true);
    expect(repaired.ws.derived?.some((d) => d.id === 'hd_bad')).toBe(false);
    expect(repaired.notes.length).toBeGreaterThan(0);
  });

  it('generates tailored publication-ready methods text and structured JSON provenance for all algorithms', () => {
    const features = ['CD3-A', 'CD4-A', 'CD8-A', 'CD19-A'];

    const tsneText = formatMethodsText(
      makeProvenance(tsneAlgorithm, features, { inferredCount: 400 }),
      {
        kind: 'tsne',
        dims: 2,
        perplexity: 30,
        maxPerplexityError: 1e-6,
        iterationsRun: 750,
        maxIterations: 750,
        earlyStopped: false,
        learningRate: 200,
        earlyExaggeration: 12,
        theta: 0.5,
        init: 'pca',
        finalKl: 0.4215,
        klCurve: [{ iter: 25, kl: 2.1 }, { iter: 750, kl: 0.4215 }],
        nEmbedded: 600,
        nInferred: 400,
        disclaimer: TSNE_QUANTITATIVE_DISCLAIMER,
      },
    );
    expect(tsneText).toContain('final KL divergence = 0.4215');
    expect(tsneText).toContain('mean k = 5 nearest-neighbour interpolation');
    expect(tsneText).toContain('not quantitative');

    const somText = formatMethodsText(
      makeProvenance(flowsomAlgorithm, features, { inferredCount: 150, scaling: 'minmax' }),
    );
    expect(somText).toContain('best-matching SOM codebook node (BMU)');

    const pgText = formatMethodsText(
      makeProvenance(phenographAlgorithm, features, { inferredCount: 250 }),
    );
    expect(pgText).toContain('k = 5 nearest-neighbour majority vote');

    const kmText = formatMethodsText(
      makeProvenance(kmeansAlgorithm, features, { inferredCount: 100 }),
    );
    expect(kmText).toContain('exact nearest cluster centroid');

    const umapText = formatMethodsText(
      makeProvenance(umapAlgorithm, features, { inferredCount: 300 }),
    );
    expect(umapText).toContain('inverse-distance weighted k = 5 nearest-neighbour interpolation');

    const ws: Workspace = emptyWorkspace();
    ws.name = 'Methods_Export_WS';
    ws.derived = [
      {
        id: 'hd_km',
        kind: 'highdim',
        name: 'k-means (k=4)',
        algorithmId: 'kmeans',
        outputs: [{ name: 'kmeans_cluster', label: 'k-means', range: 4, categorical: true }],
        provenance: makeProvenance(kmeansAlgorithm, features, { seed: 777 }),
      },
    ];
    const report = formatWorkspaceMethodsReport(ws);
    expect(report).toContain('Methods_Export_WS');
    expect(report).toContain('777');
    expect(report).toContain('Reproducibility Summary');

    const json = JSON.parse(buildProvenanceJson(ws));
    expect(json.workspaceName).toBe('Methods_Export_WS');
    expect(json.runs).toHaveLength(1);
    expect(json.runs[0].provenance.seed).toBe(777);
    expect(typeof json.runs[0].methodsText).toBe('string');
  });

  it('enforces the 1.5 GB memory guard, AbortSignal cancellation across all built-in algorithms, and zero-core-touch plugin registration', () => {
    // Memory guard: 15,000,000 events x 30 features x 4 bytes * 2.5 = 4.19 GB > 1.5 GB
    const over = checkMemoryBudget(15_000_000, 30, DEFAULT_MEMORY_BUDGET_BYTES);
    expect(over.ok).toBe(false);
    expect(over.message).toMatch(/exceeds.*safety limit/i);

    const ok = checkMemoryBudget(100_000, 30, DEFAULT_MEMORY_BUDGET_BYTES);
    expect(ok.ok).toBe(true);

    // Pre-aborted signal throws AbortError cleanly on every built-in algorithm
    const sample = makeSample('s_abort', 'AbortTest', 80, [0.4, 0.3, 0.3], 55);
    const features = MARKERS.map((m) => `${m}-A`);
    const ac = new AbortController();
    ac.abort();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const algs: HighDimAlgorithm<any>[] = [
      downsampleAlgorithm,
      pcaAlgorithm,
      tsneAlgorithm,
      umapAlgorithm,
      flowsomAlgorithm,
      phenographAlgorithm,
      kmeansAlgorithm,
    ];
    for (const alg of algs) {
      let caught: Error | null = null;
      try {
        alg.run(makeInput(sample.ds, features, 'zscore'), alg.defaultParams, () => {}, ac.signal);
      } catch (e) {
        caught = e as Error;
      }
      expect(caught).not.toBeNull();
      expect(caught!.name).toBe('AbortError');
    }

    // Plugin registry contains all 7 built-in algorithms and accepts a custom extension without modifying core
    const builtIns = listHighDimAlgorithms().map((a) => a.id);
    for (const id of ['downsample', 'pca', 'tsne', 'umap', 'flowsom', 'phenograph', 'kmeans']) {
      expect(builtIns).toContain(id);
    }

    const customPlugin: HighDimAlgorithm<{ scale: number }> = {
      id: 'test_custom_ext',
      name: 'Custom Extension',
      version: '0.1.0',
      category: 'dimred',
      description: 'Verifies plugin registry extensibility for future algorithms (X-shift, SPADE, EmbedSOM, etc.).',
      defaultParams: { scale: 2 },
      validate: (p) => (p.scale > 0 ? null : 'scale must be positive'),
      run: (input, params) => ({
        channels: [
          {
            name: 'EXT1',
            label: 'EXT1',
            values: new Float32Array(input.nEvents).fill(params.scale),
            range: 10,
          },
        ],
        warnings: [],
      }),
    };
    registerHighDimAlgorithm(customPlugin);
    const fetched = getHighDimAlgorithm('test_custom_ext');
    expect(fetched?.name).toBe('Custom Extension');
    expect(fetched?.validate({ scale: -1 })).toContain('positive');
    const out = fetched!.run(makeInput(sample.ds, features, 'none'), { scale: 3 }, () => {}, NO_ABORT);
    expect('channels' in out ? out.channels[0].values[0] : -1).toBe(3);
  });
});
