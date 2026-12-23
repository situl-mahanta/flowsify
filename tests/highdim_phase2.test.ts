// SPDX-License-Identifier: AGPL-3.0-only
// Phase (2) High-Dimensional Toolkit unit & integration tests:
// - t-SNE: perplexity calibration (< 1e-4), two 5-D Gaussians (silhouette > 0.5),
//   KL decrease, seed reproducibility, trustworthiness(k=12) > 0.9, Barnes-Hut 2D quadtree & 3D octree,
//   downsample + k=5 NN inference flagged as inferred.
// - UMAP: (a, b) curve fit vs canonical values, 3 clusters in 10-D (silhouette > 0.65),
//   trustworthiness(k=12) > 0.9, seed reproducibility, min_dist spread effect, 3-D embedding,
//   downsample + k=5 NN inference.
// - Integration: derived UMAP1/UMAP2 and tSNE1/tSNE2 channels in Engine gating, stats, FCS 3.1 export,
//   and workspace repair round-trip.

import { describe, expect, it } from 'vitest';
import type { HighDimDerived } from '../src/core/derived';
import { Engine } from '../src/core/engine';
import { parseFcs, writeFcs, type FcsChannel, type FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, sampleHasChannel, type Workspace } from '../src/core/model';
import { repairWorkspace } from '../src/core/repair';
import { silhouetteScore, trustworthiness } from '../src/highdim/embedUtils';
import { prepareMatrix } from '../src/highdim/prep';
import { getHighDimAlgorithm } from '../src/highdim/registry';
import { createRng } from '../src/highdim/rng';
import { computePerplexityP, DEFAULT_TSNE_PARAMS, tsneAlgorithm } from '../src/highdim/tsne';
import { DEFAULT_UMAP_PARAMS, findAbParams, umapAlgorithm } from '../src/highdim/umap';
import type { HighDimInput, TsneSummary, UmapSummary } from '../src/highdim/types';

function makeClusteredDataset(
  nClusters: number,
  perCluster: number,
  dims: number,
  separation: number,
  sd: number,
  seed: number,
): { input: HighDimInput; labels: Int32Array; X: Float32Array } {
  const rng = createRng(seed);
  const n = nClusters * perCluster;
  const cols = Array.from({ length: dims }, () => new Float32Array(n));
  const labels = new Int32Array(n);

  // Orthogonal-ish well-separated cluster centers
  const centers: number[][] = [];
  for (let c = 0; c < nClusters; c++) {
    const ctr = new Array<number>(dims).fill(0);
    ctr[c % dims] = separation;
    if (dims > 1) ctr[(c + 1) % dims] = (c % 2 === 0 ? 1 : -1) * separation * 0.5;
    centers.push(ctr);
  }

  let idx = 0;
  for (let c = 0; c < nClusters; c++) {
    const ctr = centers[c];
    for (let m = 0; m < perCluster; m++) {
      labels[idx] = c;
      for (let d = 0; d < dims; d++) {
        cols[d][idx] = ctr[d] + rng.nextGaussian() * sd;
      }
      idx++;
    }
  }

  const input: HighDimInput = {
    columns: cols,
    channels: Array.from({ length: dims }, (_, d) => `M${d + 1}`),
    nEvents: n,
    transform: { kind: 'none' },
    scaling: 'none',
    metric: 'euclidean',
  };
  const { data: X } = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
  return { input, labels, X };
}

function packEmbedding(cols: Float32Array[], n: number): Float32Array {
  const dims = cols.length;
  const Y = new Float32Array(n * dims);
  for (let i = 0; i < n; i++) {
    for (let d = 0; d < dims; d++) Y[i * dims + d] = cols[d][i];
  }
  return Y;
}

function meanIntraClusterDist(Y: Float32Array, labels: Int32Array, n: number, dims: number): number {
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (labels[i] !== labels[j]) continue;
      let ds = 0;
      for (let d = 0; d < dims; d++) {
        const diff = Y[i * dims + d] - Y[j * dims + d];
        ds += diff * diff;
      }
      sum += Math.sqrt(ds);
      cnt++;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function makeFcsChan(index: number, name: string, label = ''): FcsChannel {
  return {
    index,
    name,
    label,
    range: 262144,
    bits: 32,
    logDecades: 0,
    logOffset: 0,
    gain: 1,
    displayHint: 'log',
  };
}

describe('Phase 2 High-Dim — Registry', () => {
  it('registers tsne and umap plugins', () => {
    expect(getHighDimAlgorithm('tsne')?.id).toBe('tsne');
    expect(getHighDimAlgorithm('umap')?.id).toBe('umap');
  });
});

describe('Phase 2 High-Dim — t-SNE', () => {
  it('calibrates perplexity to within < 1e-4 across multiple perplexities', () => {
    const { X } = makeClusteredDataset(3, 60, 6, 8, 1.0, 11);
    const n = 180;
    const p = 6;
    for (const perp of [10, 20, 30]) {
      const aff = computePerplexityP(X, n, p, perp, { metric: 'euclidean', seed: 42 });
      expect(aff.maxPerplexityError).toBeLessThan(1e-4);
      expect(aff.edgeCount).toBeGreaterThan(0);
    }
  });

  it('separates two well-separated 5-D Gaussians in 2-D (silhouette > 0.5), decreases KL, and achieves trustworthiness(k=12) > 0.9', () => {
    const { input, labels, X } = makeClusteredDataset(2, 90, 5, 10, 1.0, 101);
    const ac = new AbortController();
    const res = tsneAlgorithm.run(
      input,
      {
        ...DEFAULT_TSNE_PARAMS,
        perplexity: 20,
        iterations: 350,
        earlyExagIters: 100,
        theta: 0,
        seed: 42,
      },
      () => {},
      ac.signal,
    ) as Exclude<ReturnType<typeof tsneAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as TsneSummary;
    expect(summary.kind).toBe('tsne');
    expect(summary.maxPerplexityError).toBeLessThan(1e-4);
    expect(summary.klCurve.length).toBeGreaterThan(3);
    expect(summary.finalKl).toBeLessThan(summary.klCurve[0].kl);
    expect(summary.disclaimer.toLowerCase()).toContain('not quantitative');

    const Y = packEmbedding([res.channels[0].values, res.channels[1].values], input.nEvents);
    const sil = silhouetteScore(Y, labels, input.nEvents, 2);
    const tw = trustworthiness(X, Y, input.nEvents, 5, 2, 12, 'euclidean');

    expect(sil).toBeGreaterThan(0.5);
    expect(tw).toBeGreaterThan(0.9);
  });

  it('is bitwise seed-reproducible and varies with different seeds (random init)', () => {
    const { input } = makeClusteredDataset(2, 50, 5, 8, 1.0, 202);
    const base = {
      ...DEFAULT_TSNE_PARAMS,
      perplexity: 15,
      iterations: 120,
      earlyExagIters: 40,
      init: 'random' as const,
      theta: 0,
    };
    const r1 = tsneAlgorithm.run(input, { ...base, seed: 77 }, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof tsneAlgorithm.run>,
      Promise<unknown>
    >;
    const r2 = tsneAlgorithm.run(input, { ...base, seed: 77 }, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof tsneAlgorithm.run>,
      Promise<unknown>
    >;
    const r3 = tsneAlgorithm.run(input, { ...base, seed: 88 }, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof tsneAlgorithm.run>,
      Promise<unknown>
    >;

    expect(Array.from(r1.channels[0].values)).toEqual(Array.from(r2.channels[0].values));
    expect(Array.from(r1.channels[1].values)).toEqual(Array.from(r2.channels[1].values));
    expect(Array.from(r1.channels[0].values)).not.toEqual(Array.from(r3.channels[0].values));
  });

  it('runs Barnes-Hut quadtree (2D) and octree (3D) cleanly on n > 600 with strong cluster separation', () => {
    // 2D Quadtree (n = 660 > 600 triggers Barnes-Hut with theta = 0.5)
    const d2 = makeClusteredDataset(3, 220, 6, 12, 1.0, 303);
    const r2 = tsneAlgorithm.run(
      d2.input,
      {
        ...DEFAULT_TSNE_PARAMS,
        perplexity: 25,
        iterations: 220,
        earlyExagIters: 80,
        theta: 0.5,
        dims: 2,
        seed: 19,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof tsneAlgorithm.run>, Promise<unknown>>;

    const s2 = r2.summary as TsneSummary;
    expect(s2.theta).toBe(0.5);
    const Y2 = packEmbedding([r2.channels[0].values, r2.channels[1].values], d2.input.nEvents);
    for (let i = 0; i < Y2.length; i++) expect(Number.isFinite(Y2[i])).toBe(true);
    expect(silhouetteScore(Y2, d2.labels, d2.input.nEvents, 2)).toBeGreaterThan(0.5);

    // 3D Octree (n = 630 > 600, dims = 3)
    const d3 = makeClusteredDataset(3, 210, 6, 12, 1.0, 304);
    const r3 = tsneAlgorithm.run(
      d3.input,
      {
        ...DEFAULT_TSNE_PARAMS,
        perplexity: 25,
        iterations: 160,
        earlyExagIters: 60,
        theta: 0.5,
        dims: 3,
        seed: 23,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof tsneAlgorithm.run>, Promise<unknown>>;

    expect(r3.channels.map((c) => c.name)).toEqual(['tSNE1', 'tSNE2', 'tSNE3']);
    const Y3 = packEmbedding(
      [r3.channels[0].values, r3.channels[1].values, r3.channels[2].values],
      d3.input.nEvents,
    );
    for (let i = 0; i < Y3.length; i++) expect(Number.isFinite(Y3[i])).toBe(true);
    expect(silhouetteScore(Y3, d3.labels, d3.input.nEvents, 3)).toBeGreaterThan(0.5);
  });

  it('auto-downsamples above maxEvents and accurately infers unembedded events via k=5 NN with inferred flag', () => {
    const { input, labels } = makeClusteredDataset(2, 150, 5, 10, 1.0, 404);
    const res = tsneAlgorithm.run(
      input,
      {
        ...DEFAULT_TSNE_PARAMS,
        perplexity: 15,
        iterations: 220,
        earlyExagIters: 70,
        maxEvents: 150,
        inferUnembedded: true,
        seed: 42,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof tsneAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as TsneSummary;
    expect(summary.nEmbedded).toBe(150);
    expect(summary.nInferred).toBe(150);
    expect(res.channels.map((c) => c.name)).toEqual(['tSNE1', 'tSNE2', 'tSNE_inferred']);
    expect(res.channels[0].inferred).toBe(true);

    const flags = res.channels[2].values;
    let computedCount = 0;
    let inferredCount = 0;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === 0) computedCount++;
      else if (flags[i] === 1) inferredCount++;
    }
    expect(computedCount).toBe(150);
    expect(inferredCount).toBe(150);

    const Y = packEmbedding([res.channels[0].values, res.channels[1].values], input.nEvents);
    expect(silhouetteScore(Y, labels, input.nEvents, 2)).toBeGreaterThan(0.5);
  });
});

describe('Phase 2 High-Dim — UMAP', () => {
  it('fits (a, b) curve parameters accurately to canonical values for spread=1.0, min_dist=0.1', () => {
    const { a, b } = findAbParams(1.0, 0.1);
    expect(a).toBeGreaterThan(1.52);
    expect(a).toBeLessThan(1.63);
    expect(b).toBeGreaterThan(0.85);
    expect(b).toBeLessThan(0.94);
  });

  it('separates 3 clusters in 10-D cleanly (silhouette > 0.65) with trustworthiness(k=12) > 0.9', () => {
    const { input, labels, X } = makeClusteredDataset(3, 80, 10, 12, 1.0, 505);
    const res = umapAlgorithm.run(
      input,
      {
        ...DEFAULT_UMAP_PARAMS,
        nNeighbors: 15,
        minDist: 0.1,
        spread: 1.0,
        epochs: 250,
        seed: 42,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof umapAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as UmapSummary;
    expect(summary.kind).toBe('umap');
    expect(res.channels.map((c) => c.name)).toEqual(['UMAP1', 'UMAP2']);

    const Y = packEmbedding([res.channels[0].values, res.channels[1].values], input.nEvents);
    const sil = silhouetteScore(Y, labels, input.nEvents, 2);
    const tw = trustworthiness(X, Y, input.nEvents, 10, 2, 12, 'euclidean');

    expect(sil).toBeGreaterThan(0.65);
    expect(tw).toBeGreaterThan(0.9);
  });

  it('is bitwise seed-reproducible', () => {
    const { input } = makeClusteredDataset(3, 50, 8, 10, 1.0, 606);
    const opts = { ...DEFAULT_UMAP_PARAMS, nNeighbors: 12, epochs: 150, seed: 314 };
    const r1 = umapAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof umapAlgorithm.run>,
      Promise<unknown>
    >;
    const r2 = umapAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof umapAlgorithm.run>,
      Promise<unknown>
    >;
    const r3 = umapAlgorithm.run(input, { ...opts, seed: 271 }, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof umapAlgorithm.run>,
      Promise<unknown>
    >;

    expect(Array.from(r1.channels[0].values)).toEqual(Array.from(r2.channels[0].values));
    expect(Array.from(r1.channels[1].values)).toEqual(Array.from(r2.channels[1].values));
    expect(Array.from(r1.channels[0].values)).not.toEqual(Array.from(r3.channels[0].values));
  });

  it('larger min_dist increases intra-cluster spread relative to tight min_dist', () => {
    const { input, labels } = makeClusteredDataset(3, 60, 8, 12, 1.0, 707);
    const tight = umapAlgorithm.run(
      input,
      { ...DEFAULT_UMAP_PARAMS, nNeighbors: 15, minDist: 0.02, spread: 1.0, epochs: 220, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof umapAlgorithm.run>, Promise<unknown>>;

    const loose = umapAlgorithm.run(
      input,
      { ...DEFAULT_UMAP_PARAMS, nNeighbors: 15, minDist: 0.8, spread: 1.0, epochs: 220, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof umapAlgorithm.run>, Promise<unknown>>;

    const YTight = packEmbedding([tight.channels[0].values, tight.channels[1].values], input.nEvents);
    const YLoose = packEmbedding([loose.channels[0].values, loose.channels[1].values], input.nEvents);

    const spreadTight = meanIntraClusterDist(YTight, labels, input.nEvents, 2);
    const spreadLoose = meanIntraClusterDist(YLoose, labels, input.nEvents, 2);
    expect(spreadLoose).toBeGreaterThan(spreadTight * 1.25);
  });

  it('supports 3-D embedding and downsample + k=5 NN inference', () => {
    const { input, labels } = makeClusteredDataset(3, 90, 8, 12, 1.0, 808);
    const res = umapAlgorithm.run(
      input,
      {
        ...DEFAULT_UMAP_PARAMS,
        dims: 3,
        nNeighbors: 15,
        epochs: 200,
        maxEvents: 150,
        inferUnembedded: true,
        seed: 42,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof umapAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as UmapSummary;
    expect(summary.dims).toBe(3);
    expect(summary.nEmbedded).toBe(150);
    expect(summary.nInferred).toBe(120);
    expect(res.channels.map((c) => c.name)).toEqual(['UMAP1', 'UMAP2', 'UMAP3', 'UMAP_inferred']);

    const Y3 = packEmbedding(
      [res.channels[0].values, res.channels[1].values, res.channels[2].values],
      input.nEvents,
    );
    expect(silhouetteScore(Y3, labels, input.nEvents, 3)).toBeGreaterThan(0.6);
  });
});

describe('Phase 2 High-Dim — Engine Gating, Stats, FCS 3.1 Export & Repair Integration', () => {
  it('exposes UMAP1/UMAP2 and tSNE1/tSNE2 as native derived channels for gating, FCS 3.1 export, and repair', () => {
    const { input } = makeClusteredDataset(2, 60, 5, 10, 1.0, 909);
    const n = input.nEvents;

    const umapRes = umapAlgorithm.run(
      input,
      { ...DEFAULT_UMAP_PARAMS, nNeighbors: 12, epochs: 150, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof umapAlgorithm.run>, Promise<unknown>>;

    const tsneRes = tsneAlgorithm.run(
      input,
      { ...DEFAULT_TSNE_PARAMS, perplexity: 15, iterations: 150, earlyExagIters: 50, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof tsneAlgorithm.run>, Promise<unknown>>;

    const ds: FcsDataset = {
      version: 'FCS3.1',
      eventCount: n,
      channels: input.channels.map((name, idx) => makeFcsChan(idx + 1, name, name)),
      data: input.columns,
      keywords: { $FIL: 's1.fcs', $TOT: String(n), $PAR: String(input.channels.length) },
      warnings: [],
    };

    const eng = new Engine();
    eng.addSample('s1', ds);

    const umapDef: HighDimDerived = {
      id: 'hd_umap',
      kind: 'highdim',
      name: 'UMAP (s1)',
      algorithmId: 'umap',
      outputs: umapRes.channels.map((c) => ({ name: c.name, label: c.label, range: 20 })),
      samples: ['s1'],
      provenance: {
        runId: 'hd_umap',
        algorithmId: 'umap',
        algorithmName: 'UMAP',
        algorithmVersion: '1.0.0',
        appVersion: 'test',
        timestamp: new Date().toISOString(),
        seed: 42,
        params: { nNeighbors: 12, minDist: 0.1 },
        features: input.channels,
        transform: { kind: 'none' },
        scaling: 'none',
        metric: 'euclidean',
        sourceSampleIds: ['s1'],
        sourceSampleNames: ['Sample 1'],
        sourcePopId: 'root',
        sourcePopName: 'All Events',
        nEventsInput: n,
        nEventsComputed: n,
        downsampled: false,
        warnings: [],
      },
      summary: umapRes.summary,
    };

    const tsneDef: HighDimDerived = {
      id: 'hd_tsne',
      kind: 'highdim',
      name: 't-SNE (s1)',
      algorithmId: 'tsne',
      outputs: tsneRes.channels.map((c) => ({ name: c.name, label: c.label, range: 20 })),
      samples: ['s1'],
      provenance: {
        runId: 'hd_tsne',
        algorithmId: 'tsne',
        algorithmName: 't-SNE',
        algorithmVersion: '1.0.0',
        appVersion: 'test',
        timestamp: new Date().toISOString(),
        seed: 42,
        params: { perplexity: 15, iterations: 150 },
        features: input.channels,
        transform: { kind: 'none' },
        scaling: 'none',
        metric: 'euclidean',
        sourceSampleIds: ['s1'],
        sourceSampleNames: ['Sample 1'],
        sourcePopId: 'root',
        sourcePopName: 'All Events',
        nEventsInput: n,
        nEventsComputed: n,
        downsampled: false,
        warnings: [],
      },
      summary: tsneRes.summary,
    };

    eng.setComputedDerived('hd_umap', 's1', umapRes.channels.map((c) => c.values));
    eng.setComputedDerived('hd_tsne', 's1', tsneRes.channels.map((c) => c.values));

    const ws: Workspace = emptyWorkspace();
    ws.samples.push({
      id: 's1',
      name: 'Sample 1',
      fileName: 's1.fcs',
      fileSize: 1000,
      eventCount: n,
      channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })),
      compId: null,
      info: {},
    });
    ws.derived = [umapDef, tsneDef];
    ws.scales['UMAP1'] = { type: 'linear', min: -20, max: 20 };
    ws.scales['UMAP2'] = { type: 'linear', min: -20, max: 20 };
    ws.scales['tSNE1'] = { type: 'linear', min: -50, max: 50 };
    ws.scales['tSNE2'] = { type: 'linear', min: -50, max: 50 };
    ws.populations.push({
      id: 'pop_umap_pos',
      name: 'UMAP1 > 0',
      parentId: null,
      gate: { type: 'range', x: 'UMAP1', min: 0, max: 1e6 },
      color: '#2563eb',
    });

    expect(sampleHasChannel(ws, 's1', 'UMAP1')).toBe(true);
    expect(sampleHasChannel(ws, 's1', 'tSNE2')).toBe(true);

    // Gating on UMAP1 works natively
    const gatedCount = eng.count(ws, 's1', 'pop_umap_pos');
    expect(gatedCount).toBeGreaterThan(0);
    expect(gatedCount).toBeLessThan(n);

    // Repair round-trip keeps HighDimDerived intact with zero repair notes
    const { ws: repaired, notes } = repairWorkspace(JSON.parse(JSON.stringify(ws)));
    expect(notes).toEqual([]);
    expect(repaired.derived?.length).toBe(2);

    // FCS 3.1 export with derived UMAP & tSNE channels parses cleanly back
    const extraChans = [
      ...umapDef.outputs.map((o, i) => ({
        chan: makeFcsChan(ds.channels.length + i + 1, o.name, o.label ?? o.name),
        values: umapRes.channels[i].values,
      })),
      ...tsneDef.outputs.map((o, i) => ({
        chan: makeFcsChan(ds.channels.length + umapDef.outputs.length + i + 1, o.name, o.label ?? o.name),
        values: tsneRes.channels[i].values,
      })),
    ];
    const exportDs: FcsDataset = {
      ...ds,
      channels: [...ds.channels, ...extraChans.map((e) => e.chan)],
      data: [...ds.data, ...extraChans.map((e) => e.values)],
    };
    const bytes = writeFcs(exportDs);
    const parsed = parseFcs(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    expect(parsed.eventCount).toBe(n);
    const names = parsed.channels.map((c) => c.name);
    expect(names).toContain('UMAP1');
    expect(names).toContain('UMAP2');
    expect(names).toContain('tSNE1');
    expect(names).toContain('tSNE2');
  });
});
