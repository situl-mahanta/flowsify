// SPDX-License-Identifier: AGPL-3.0-only
// Phase (3) High-Dimensional Toolkit unit & integration tests:
// - Registry: flowsom, phenograph, kmeans registered under category 'cluster'
// - Cluster utils: adjustedRandIndex, agglomerativeAverageLinkage
// - k-means: 4 well-separated 6-D Gaussians (ARI > 0.98), best-of-10 <= nInit=1 inertia,
//   bitwise seed reproducibility, exact assignToNearestCentroid on held-out events
// - FlowSOM: exact Prim MST weight & connectivity, 5 well-separated 8-D Gaussians (ARI > 0.9),
//   FlowSOM_metacluster & FlowSOM_node outputs, connected MST with nNodes-1 edges,
//   bitwise seed reproducibility, assignToFlowSomCodebook on held-out events, per-sample abundance
// - PhenoGraph: 4 well-separated 8-D Gaussians (modularity > 0.5, ARI > 0.9), resolution gamma control,
//   bitwise seed reproducibility, auto-downsample + k=5 NN vote inference with PhenoGraph_inferred flag
// - Integration: cluster channels in Engine gating (range [c-0.5, c+0.5]), FCS 3.1 round-trip, repairWorkspace.

import { describe, expect, it } from 'vitest';
import type { HighDimDerived } from '../src/core/derived';
import { Engine } from '../src/core/engine';
import { parseFcs, writeFcs, type FcsChannel, type FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, sampleHasChannel, type Workspace } from '../src/core/model';
import { repairWorkspace } from '../src/core/repair';
import { adjustedRandIndex, agglomerativeAverageLinkage } from '../src/highdim/clusterUtils';
import {
  assignToFlowSomCodebook,
  buildPrimMst,
  DEFAULT_FLOWSOM_PARAMS,
  flowsomAlgorithm,
} from '../src/highdim/flowsom';
import { assignToNearestCentroid, DEFAULT_KMEANS_PARAMS, kmeansAlgorithm } from '../src/highdim/kmeans';
import { DEFAULT_PHENOGRAPH_PARAMS, phenographAlgorithm } from '../src/highdim/phenograph';
import { prepareMatrix } from '../src/highdim/prep';
import { getHighDimAlgorithm } from '../src/highdim/registry';
import { createRng } from '../src/highdim/rng';
import type { FlowSomSummary, HighDimInput, KMeansSummary, PhenoGraphSummary } from '../src/highdim/types';

function makeGaussianClusters(
  centers: number[][],
  perCluster: number,
  sd: number,
  seed: number,
  sampleIds?: Int32Array,
  sampleNames?: string[],
): { input: HighDimInput; labels: Int32Array; X: Float32Array } {
  const rng = createRng(seed);
  const k = centers.length;
  const dims = centers[0].length;
  const n = k * perCluster;
  const cols = Array.from({ length: dims }, () => new Float32Array(n));
  const labels = new Int32Array(n);

  let idx = 0;
  for (let c = 0; c < k; c++) {
    const ctr = centers[c];
    for (let m = 0; m < perCluster; m++) {
      labels[idx] = c + 1;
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
    ...(sampleIds ? { sampleIds } : {}),
    ...(sampleNames ? { sampleNames } : {}),
  };
  const { data: X } = prepareMatrix(input.columns, input.channels, input.transform, input.scaling);
  return { input, labels, X };
}

function makeOrthogonalCenters(nClusters: number, dims: number, separation: number): number[][] {
  const centers: number[][] = [];
  for (let c = 0; c < nClusters; c++) {
    const ctr = new Array<number>(dims).fill(0);
    ctr[c % dims] = separation;
    if (dims > 1) ctr[(c + 1) % dims] = (c % 2 === 0 ? 1 : -1) * separation * 0.5;
    if (dims > 2 && c >= dims) ctr[(c + 2) % dims] = -separation;
    centers.push(ctr);
  }
  return centers;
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
    displayHint: 'lin',
  };
}

function isConnectedTree(nNodes: number, edges: { u: number; v: number }[]): boolean {
  if (edges.length !== nNodes - 1) return false;
  const adj: number[][] = Array.from({ length: nNodes }, () => []);
  for (const e of edges) {
    adj[e.u].push(e.v);
    adj[e.v].push(e.u);
  }
  const seen = new Uint8Array(nNodes);
  const stack = [0];
  seen[0] = 1;
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    visited++;
    for (const nb of adj[cur]) {
      if (!seen[nb]) {
        seen[nb] = 1;
        stack.push(nb);
      }
    }
  }
  return visited === nNodes;
}

describe('Phase 3 High-Dim — Registry & Cluster Utils', () => {
  it('registers flowsom, phenograph, and kmeans under category cluster', () => {
    for (const id of ['flowsom', 'phenograph', 'kmeans']) {
      const alg = getHighDimAlgorithm(id);
      expect(alg?.id).toBe(id);
      expect(alg?.category).toBe('cluster');
    }
  });

  it('adjustedRandIndex returns 1 for permuted identical labels and near 0 for independent random labels', () => {
    const a = [1, 1, 1, 2, 2, 2, 3, 3, 3];
    const permuted = [3, 3, 3, 1, 1, 1, 2, 2, 2];
    expect(adjustedRandIndex(a, permuted)).toBeCloseTo(1.0, 10);

    const rng = createRng(1234);
    const r1 = Array.from({ length: 400 }, () => rng.nextInt(4) + 1);
    const r2 = Array.from({ length: 400 }, () => rng.nextInt(4) + 1);
    expect(Math.abs(adjustedRandIndex(r1, r2))).toBeLessThan(0.05);
  });

  it('agglomerativeAverageLinkage builds exact merges, valid leafOrder, and recovers clean groups', () => {
    // Two tight groups of 3 points separated by distance 10
    const pts = [0, 0.2, 0.4, 10.0, 10.1, 10.3];
    const n = pts.length;
    const D = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) D[i * n + j] = Math.abs(pts[i] - pts[j]);
    }
    const res = agglomerativeAverageLinkage(D, n, 2);
    expect(res.merges.length).toBe(n - 1);
    expect([...res.leafOrder].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(adjustedRandIndex(res.assignments, [0, 0, 0, 1, 1, 1])).toBeCloseTo(1.0, 10);
  });
});

describe('Phase 3 High-Dim — k-means', () => {
  it('recovers 4 well-separated 6-D Gaussians (ARI > 0.98) and is bitwise seed-reproducible', () => {
    const centers = makeOrthogonalCenters(4, 6, 12);
    const { input, labels } = makeGaussianClusters(centers, 90, 1.0, 101);
    const opts = { ...DEFAULT_KMEANS_PARAMS, k: 4, nInit: 10, seed: 42 };

    const r1 = kmeansAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof kmeansAlgorithm.run>,
      Promise<unknown>
    >;
    const r2 = kmeansAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof kmeansAlgorithm.run>,
      Promise<unknown>
    >;

    const summary = r1.summary as KMeansSummary;
    expect(summary.kind).toBe('kmeans');
    expect(summary.k).toBe(4);
    expect(summary.clusters.length).toBe(4);
    expect(summary.clusters.reduce((s, c) => s + c.count, 0)).toBe(input.nEvents);
    expect(r1.channels[0].name).toBe('kmeans_cluster');
    expect(r1.channels[0].categorical).toBe(true);

    expect(adjustedRandIndex(r1.channels[0].values, labels)).toBeGreaterThan(0.98);
    expect(Array.from(r1.channels[0].values)).toEqual(Array.from(r2.channels[0].values));
  });

  it('best-of-10 restarts achieves inertia <= single restart and maps held-out points accurately', () => {
    const centers = makeOrthogonalCenters(5, 6, 10);
    const train = makeGaussianClusters(centers, 80, 1.0, 202);
    const test = makeGaussianClusters(centers, 40, 1.0, 203);

    const single = kmeansAlgorithm.run(
      train.input,
      { ...DEFAULT_KMEANS_PARAMS, k: 5, nInit: 1, seed: 7 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof kmeansAlgorithm.run>, Promise<unknown>>;

    const multi = kmeansAlgorithm.run(
      train.input,
      { ...DEFAULT_KMEANS_PARAMS, k: 5, nInit: 10, seed: 7 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof kmeansAlgorithm.run>, Promise<unknown>>;

    const s1 = single.summary as KMeansSummary;
    const s10 = multi.summary as KMeansSummary;
    expect(s10.inertia).toBeLessThanOrEqual(s1.inertia + 1e-9);

    const assigned = assignToNearestCentroid(test.X, test.input.nEvents, 6, s10.centroids);
    expect(adjustedRandIndex(assigned, test.labels)).toBeGreaterThan(0.98);
  });
});

describe('Phase 3 High-Dim — FlowSOM', () => {
  it('buildPrimMst produces exact minimal weight spanning tree on a known 4-node graph', () => {
    // Complete graph on 4 vertices with unique MST edges: (0,1)=1, (1,2)=2, (2,3)=3 -> total weight 6
    const M = [
      [0, 1, 5, 9],
      [1, 0, 2, 7],
      [5, 2, 0, 3],
      [9, 7, 3, 0],
    ];
    const flat = new Float64Array(16);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) flat[i * 4 + j] = M[i][j];
    }
    const edges = buildPrimMst(flat, 4);
    expect(edges.length).toBe(3);
    expect(isConnectedTree(4, edges)).toBe(true);
    const totalWeight = edges.reduce((s, e) => s + e.weight, 0);
    expect(totalWeight).toBeCloseTo(6, 10);
  });

  it('recovers 5 well-separated 8-D Gaussians (ARI > 0.9), builds connected MST, is reproducible, and maps held-out events', () => {
    const centers = makeOrthogonalCenters(5, 8, 12);
    const train = makeGaussianClusters(centers, 100, 1.0, 303);
    const test = makeGaussianClusters(centers, 40, 1.0, 304);

    const opts = {
      ...DEFAULT_FLOWSOM_PARAMS,
      gridX: 6,
      gridY: 6,
      rlen: 10,
      nMetaclusters: 5,
      consensusRuns: 20,
      seed: 42,
    };

    const r1 = flowsomAlgorithm.run(train.input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof flowsomAlgorithm.run>,
      Promise<unknown>
    >;
    const r2 = flowsomAlgorithm.run(train.input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof flowsomAlgorithm.run>,
      Promise<unknown>
    >;

    const summary = r1.summary as FlowSomSummary;
    expect(summary.kind).toBe('flowsom');
    expect(summary.nNodes).toBe(36);
    expect(summary.nMetaclusters).toBe(5);
    expect(r1.channels.map((c) => c.name)).toEqual(['FlowSOM_metacluster', 'FlowSOM_node']);
    expect(isConnectedTree(36, summary.mstEdges)).toBe(true);
    expect(summary.mstLayout.length).toBe(36);
    for (const [x, y] of summary.mstLayout) {
      expect(x).toBeGreaterThanOrEqual(-1.001);
      expect(x).toBeLessThanOrEqual(1.001);
      expect(y).toBeGreaterThanOrEqual(-1.001);
      expect(y).toBeLessThanOrEqual(1.001);
    }

    const totalCount = summary.clusters.reduce((s, c) => s + c.count, 0);
    expect(totalCount).toBe(train.input.nEvents);
    expect(adjustedRandIndex(r1.channels[0].values, train.labels)).toBeGreaterThan(0.9);

    // Bitwise seed reproducibility
    expect(Array.from(r1.channels[0].values)).toEqual(Array.from(r2.channels[0].values));
    expect(Array.from(r1.channels[1].values)).toEqual(Array.from(r2.channels[1].values));

    // Exact BMU mapping of held-out events
    const mapped = assignToFlowSomCodebook(
      test.X,
      test.input.nEvents,
      8,
      summary.codebook,
      summary.nodeMetacluster,
    );
    expect(adjustedRandIndex(mapped.metaclusters, test.labels)).toBeGreaterThan(0.9);
  });

  it('tracks per-sample abundance breakdown accurately when sampleIds/sampleNames are provided', () => {
    const centers = makeOrthogonalCenters(3, 6, 12);
    const n = 3 * 60;
    const sampleIds = new Int32Array(n);
    // Sample 0 has clusters 1 & 2; Sample 1 has clusters 2 & 3
    for (let i = 0; i < n; i++) sampleIds[i] = i < 90 ? 0 : 1;
    const { input } = makeGaussianClusters(centers, 60, 0.9, 305, sampleIds, ['Ctrl', 'Stim']);

    const res = flowsomAlgorithm.run(
      input,
      { ...DEFAULT_FLOWSOM_PARAMS, gridX: 4, gridY: 4, rlen: 8, nMetaclusters: 3, consensusRuns: 15, seed: 11 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof flowsomAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as FlowSomSummary;
    expect(summary.sampleNames).toEqual(['Ctrl', 'Stim']);
    const sumSample0 = summary.clusters.reduce((s, c) => s + (c.perSampleCounts?.[0] ?? 0), 0);
    const sumSample1 = summary.clusters.reduce((s, c) => s + (c.perSampleCounts?.[1] ?? 0), 0);
    const pctSample0 = summary.clusters.reduce((s, c) => s + (c.perSamplePcts?.[0] ?? 0), 0);
    const pctSample1 = summary.clusters.reduce((s, c) => s + (c.perSamplePcts?.[1] ?? 0), 0);
    expect(sumSample0).toBe(90);
    expect(sumSample1).toBe(90);
    expect(pctSample0).toBeCloseTo(100, 6);
    expect(pctSample1).toBeCloseTo(100, 6);
  });
});

describe('Phase 3 High-Dim — PhenoGraph', () => {
  it('recovers 4 well-separated 8-D Gaussians with high modularity (> 0.5), ARI > 0.9, and seed reproducibility', () => {
    const centers = makeOrthogonalCenters(4, 8, 12);
    const { input, labels } = makeGaussianClusters(centers, 75, 1.0, 401);
    const opts = { ...DEFAULT_PHENOGRAPH_PARAMS, k: 20, resolution: 1.0, seed: 42 };

    const r1 = phenographAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof phenographAlgorithm.run>,
      Promise<unknown>
    >;
    const r2 = phenographAlgorithm.run(input, opts, () => {}, new AbortController().signal) as Exclude<
      ReturnType<typeof phenographAlgorithm.run>,
      Promise<unknown>
    >;

    const summary = r1.summary as PhenoGraphSummary;
    expect(summary.kind).toBe('phenograph');
    expect(summary.modularity).toBeGreaterThan(0.5);
    expect(summary.nClusters).toBeGreaterThanOrEqual(4);
    expect(adjustedRandIndex(r1.channels[0].values, labels)).toBeGreaterThan(0.9);
    expect(Array.from(r1.channels[0].values)).toEqual(Array.from(r2.channels[0].values));
  });

  it('resolution parameter gamma controls cluster granularity (higher gamma -> >= clusters)', () => {
    // 6 clusters arranged as 3 pairs of nearby subclusters so low gamma merges pairs while high gamma splits them
    const centers = [
      [0, 0, 0, 0, 0, 0],
      [2.6, 0, 0, 0, 0, 0],
      [0, 14, 0, 0, 0, 0],
      [0, 16.6, 0, 0, 0, 0],
      [0, 0, 14, 0, 0, 0],
      [0, 0, 16.6, 0, 0, 0],
    ];
    const { input } = makeGaussianClusters(centers, 55, 0.75, 402);

    const coarse = phenographAlgorithm.run(
      input,
      { ...DEFAULT_PHENOGRAPH_PARAMS, k: 25, resolution: 0.3, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof phenographAlgorithm.run>, Promise<unknown>>;

    const fine = phenographAlgorithm.run(
      input,
      { ...DEFAULT_PHENOGRAPH_PARAMS, k: 25, resolution: 2.5, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof phenographAlgorithm.run>, Promise<unknown>>;

    const sCoarse = coarse.summary as PhenoGraphSummary;
    const sFine = fine.summary as PhenoGraphSummary;
    expect(sFine.nClusters).toBeGreaterThan(sCoarse.nClusters);
  });

  it('auto-downsamples above maxEvents and infers remaining cluster labels via k=5 NN vote with inferred flag', () => {
    const centers = makeOrthogonalCenters(3, 6, 12);
    const { input, labels } = makeGaussianClusters(centers, 120, 1.0, 403);

    const res = phenographAlgorithm.run(
      input,
      {
        ...DEFAULT_PHENOGRAPH_PARAMS,
        k: 15,
        resolution: 1.0,
        maxEvents: 180,
        inferUnclustered: true,
        seed: 42,
      },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof phenographAlgorithm.run>, Promise<unknown>>;

    const summary = res.summary as PhenoGraphSummary;
    expect(summary.nClustered).toBe(180);
    expect(summary.nInferred).toBe(180);
    expect(res.channels.map((c) => c.name)).toEqual(['PhenoGraph_cluster', 'PhenoGraph_cluster_inferred']);
    expect(res.channels[0].inferred).toBe(true);

    const flags = res.channels[1].values;
    let c0 = 0;
    let c1 = 0;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === 0) c0++;
      else if (flags[i] === 1) c1++;
    }
    expect(c0).toBe(180);
    expect(c1).toBe(180);
    expect(adjustedRandIndex(res.channels[0].values, labels)).toBeGreaterThan(0.9);
  });
});

describe('Phase 3 High-Dim — Engine Gating, FCS 3.1 Export & Repair Integration', () => {
  it('exposes FlowSOM, PhenoGraph, and k-means channels for range gating, repair, and FCS 3.1 round-trip', () => {
    const centers = makeOrthogonalCenters(3, 6, 12);
    const { input } = makeGaussianClusters(centers, 60, 0.9, 505);
    const n = input.nEvents;

    const somRes = flowsomAlgorithm.run(
      input,
      { ...DEFAULT_FLOWSOM_PARAMS, gridX: 4, gridY: 4, rlen: 8, nMetaclusters: 3, consensusRuns: 15, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof flowsomAlgorithm.run>, Promise<unknown>>;

    const pgRes = phenographAlgorithm.run(
      input,
      { ...DEFAULT_PHENOGRAPH_PARAMS, k: 15, resolution: 1.0, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof phenographAlgorithm.run>, Promise<unknown>>;

    const kmRes = kmeansAlgorithm.run(
      input,
      { ...DEFAULT_KMEANS_PARAMS, k: 3, nInit: 5, seed: 42 },
      () => {},
      new AbortController().signal,
    ) as Exclude<ReturnType<typeof kmeansAlgorithm.run>, Promise<unknown>>;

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

    const makeDef = (
      id: string,
      algId: string,
      algName: string,
      res: typeof somRes,
    ): HighDimDerived => ({
      id,
      kind: 'highdim',
      name: `${algName} (s1)`,
      algorithmId: algId,
      outputs: res.channels.map((c) => ({ name: c.name, label: c.label, range: c.range ?? 10 })),
      samples: ['s1'],
      provenance: {
        runId: id,
        algorithmId: algId,
        algorithmName: algName,
        algorithmVersion: '1.0.0',
        appVersion: 'test',
        timestamp: new Date().toISOString(),
        seed: 42,
        params: {},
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
      summary: res.summary,
    });

    const somDef = makeDef('hd_som', 'flowsom', 'FlowSOM', somRes);
    const pgDef = makeDef('hd_pg', 'phenograph', 'PhenoGraph', pgRes);
    const kmDef = makeDef('hd_km', 'kmeans', 'k-means', kmRes);

    eng.setComputedDerived('hd_som', 's1', somRes.channels.map((c) => c.values));
    eng.setComputedDerived('hd_pg', 's1', pgRes.channels.map((c) => c.values));
    eng.setComputedDerived('hd_km', 's1', kmRes.channels.map((c) => c.values));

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
    ws.derived = [somDef, pgDef, kmDef];
    ws.scales['FlowSOM_metacluster'] = { type: 'linear', min: 0, max: 4 };
    ws.scales['FlowSOM_node'] = { type: 'linear', min: 0, max: 17 };
    ws.scales['PhenoGraph_cluster'] = { type: 'linear', min: 0, max: 10 };
    ws.scales['kmeans_cluster'] = { type: 'linear', min: 0, max: 4 };
    // Gate specifically on FlowSOM metacluster #2 via standard FlowState range gate [1.5, 2.5)
    ws.populations.push({
      id: 'pop_som_mc2',
      name: 'FlowSOM Metacluster 2',
      parentId: null,
      gate: { type: 'range', x: 'FlowSOM_metacluster', min: 1.5, max: 2.5 },
      color: '#16a34a',
    });

    expect(sampleHasChannel(ws, 's1', 'FlowSOM_metacluster')).toBe(true);
    expect(sampleHasChannel(ws, 's1', 'FlowSOM_node')).toBe(true);
    expect(sampleHasChannel(ws, 's1', 'PhenoGraph_cluster')).toBe(true);
    expect(sampleHasChannel(ws, 's1', 'kmeans_cluster')).toBe(true);

    const somSummary = somRes.summary as FlowSomSummary;
    const expectedMc2Count = somSummary.clusters.find((c) => c.id === 2)!.count;
    expect(eng.count(ws, 's1', 'pop_som_mc2')).toBe(expectedMc2Count);

    // Repair round-trip preserves all 3 clustering HighDimDerived definitions cleanly
    const { ws: repaired, notes } = repairWorkspace(JSON.parse(JSON.stringify(ws)));
    expect(notes).toEqual([]);
    expect(repaired.derived?.length).toBe(3);

    // FCS 3.1 export & re-parse round-trip of all cluster channels
    const allDerived = [
      ...somRes.channels,
      ...pgRes.channels,
      ...kmRes.channels,
    ];
    const exportDs: FcsDataset = {
      ...ds,
      channels: [
        ...ds.channels,
        ...allDerived.map((c, idx) => makeFcsChan(ds.channels.length + idx + 1, c.name, c.label)),
      ],
      data: [...ds.data, ...allDerived.map((c) => c.values)],
    };
    const bytes = writeFcs(exportDs);
    const parsed = parseFcs(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    expect(parsed.eventCount).toBe(n);
    const parsedNames = parsed.channels.map((c) => c.name);
    expect(parsedNames).toContain('FlowSOM_metacluster');
    expect(parsedNames).toContain('FlowSOM_node');
    expect(parsedNames).toContain('PhenoGraph_cluster');
    expect(parsedNames).toContain('kmeans_cluster');

    // Verify exact categorical cluster IDs round-tripped
    const mcIdx = parsedNames.indexOf('FlowSOM_metacluster');
    expect(Array.from(parsed.data[mcIdx])).toEqual(Array.from(somRes.channels[0].values));
  });
});
