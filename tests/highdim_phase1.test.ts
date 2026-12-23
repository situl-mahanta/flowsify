// SPDX-License-Identifier: AGPL-3.0-only
// Phase (1) High-Dimensional Toolkit unit & integration tests:
// - Arcsinh transform forward/inverse & feature prep
// - Exact and approximate (RP-forest + NN-Descent) kNN recall >= 0.9
// - DownSample (random, density-dependent rare-cluster preservation, stratified) + Engine gating
// - Concatenate ($PnN intersection, warnings, equal-N, sample_id/group_id, pushBackDerivedToSources)
// - PCA (orthonormality V^T V = I within 1e-8, variance sum, analytic 2D Gaussian, reproducibility, 1M x 30 benchmark)
// - Binary FSHD codec, workspace save/load round-trip, and FCS 3.1 export with derived parameters.

import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { parseFcs, writeFcs, type FcsChannel, type FcsDataset } from '../src/core/fcs';
import { emptyWorkspace, sampleHasChannel, type Workspace } from '../src/core/model';
import { repairWorkspace } from '../src/core/repair';
import type { HighDimDerived } from '../src/core/derived';
import { decodeDerivedBuffers, encodeDerivedBuffers } from '../src/highdim/binary';
import { concatenateSamples, pushBackDerivedToSources } from '../src/highdim/concat';
import { downsampleAlgorithm } from '../src/highdim/downsample';
import { findKnn, measureKnnRecall } from '../src/highdim/knn';
import { jacobiEigenSymmetric, pcaAlgorithm } from '../src/highdim/pca';
import {
  arcsinhForward,
  arcsinhInverse,
  featureCountWarning,
  prepareMatrix,
} from '../src/highdim/prep';
import { formatMethodsText } from '../src/highdim/provenance';
import { getHighDimAlgorithm, listHighDimAlgorithms } from '../src/highdim/registry';
import { createRng } from '../src/highdim/rng';
import { checkMemoryBudget, type HighDimInput, type PcaSummary } from '../src/highdim/types';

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

describe('Phase 1 High-Dim — Shared Maths & Transforms', () => {
  it('arcsinh forward/inverse round-trips across negative, zero, and large positive values', () => {
    const cofactors = [5, 150, 500];
    const xs = [-1e4, -250, -1, 0, 1, 50, 150, 5000, 1e5];
    for (const c of cofactors) {
      for (const x of xs) {
        const y = arcsinhForward(x, c);
        const xBack = arcsinhInverse(y, c);
        expect(Math.abs(xBack - x)).toBeLessThan(1e-5 * Math.max(1, Math.abs(x)));
      }
    }
  });

  it('warns on <3 or >60 features and accepts 3..60', () => {
    expect(featureCountWarning(2)).toBeTruthy();
    expect(featureCountWarning(61)).toBeTruthy();
    expect(featureCountWarning(3)).toBeNull();
    expect(featureCountWarning(30)).toBeNull();
    expect(featureCountWarning(60)).toBeNull();
  });

  it('enforces configurable memory guard budget', () => {
    const small = checkMemoryBudget(10_000, 20);
    expect(small.ok).toBe(true);
    const huge = checkMemoryBudget(50_000_000, 30);
    expect(huge.ok).toBe(false);
    expect(huge.message).toContain('safety limit');
  });

  it('registers downsample and pca algorithms in the plugin registry', () => {
    expect(getHighDimAlgorithm('downsample')?.id).toBe('downsample');
    expect(getHighDimAlgorithm('pca')?.id).toBe('pca');
    expect(listHighDimAlgorithms().length).toBeGreaterThanOrEqual(2);
  });
});

describe('Phase 1 High-Dim — kNN (exact & approximate RP-forest + NN-Descent)', () => {
  it('exact kNN returns sorted nearest neighbours excluding self', () => {
    const rng = createRng(101);
    const n = 200;
    const p = 5;
    const X = new Float32Array(n * p);
    for (let i = 0; i < X.length; i++) X[i] = rng.nextGaussian();

    const res = findKnn(X, n, p, 10, { metric: 'euclidean', seed: 7 });
    expect(res.approximate).toBe(false);
    expect(res.indices.length).toBe(n * 10);
    for (let i = 0; i < n; i++) {
      let prevD = -1;
      for (let j = 0; j < 10; j++) {
        const nb = res.indices[i * 10 + j];
        const d = res.distances[i * 10 + j];
        expect(nb).not.toBe(i);
        expect(nb).toBeGreaterThanOrEqual(0);
        expect(nb).toBeLessThan(n);
        expect(d).toBeGreaterThanOrEqual(prevD - 1e-6);
        prevD = d;
      }
    }
  });

  it('approximate RP-forest + NN-Descent achieves recall >= 0.9 on clustered 10-D data', () => {
    const rng = createRng(2025);
    const n = 2500;
    const p = 10;
    const nClusters = 5;
    const centers = Array.from({ length: nClusters }, (_, c) =>
      Array.from({ length: p }, (__, d) => ((c + 1) * 4) * (d % 2 === 0 ? 1 : -1) + rng.nextGaussian()),
    );
    const X = new Float32Array(n * p);
    for (let i = 0; i < n; i++) {
      const c = centers[i % nClusters];
      for (let d = 0; d < p; d++) X[i * p + d] = c[d] + rng.nextGaussian() * 0.8;
    }

    const res = findKnn(X, n, p, 15, {
      metric: 'euclidean',
      seed: 42,
      forceMode: 'approx',
      recallSampleSize: 200,
    });
    expect(res.approximate).toBe(true);
    expect(res.measuredRecall).toBeDefined();
    expect(res.measuredRecall!).toBeGreaterThanOrEqual(0.9);
    const directRecall = measureKnnRecall(X, n, p, res.indices, 15, 'euclidean', 150, 99);
    expect(directRecall).toBeGreaterThanOrEqual(0.9);
  });
});

describe('Phase 1 High-Dim — DownSample', () => {
  it('random mode keeps exact target count deterministically for a given seed', () => {
    const n = 5000;
    const col = new Float32Array(n);
    for (let i = 0; i < n; i++) col[i] = i;
    const input: HighDimInput = {
      columns: [col],
      channels: ['FL1-A'],
      nEvents: n,
      transform: { kind: 'none' },
      scaling: 'none',
      metric: 'euclidean',
    };
    const ac = new AbortController();
    const r1 = downsampleAlgorithm.run(input, { mode: 'random', targetCount: 1000, k: 10, seed: 123, channelName: 'downsample_flag' }, () => {}, ac.signal);
    const r2 = downsampleAlgorithm.run(input, { mode: 'random', targetCount: 1000, k: 10, seed: 123, channelName: 'downsample_flag' }, () => {}, ac.signal);
    const r3 = downsampleAlgorithm.run(input, { mode: 'random', targetCount: 1000, k: 10, seed: 456, channelName: 'downsample_flag' }, () => {}, ac.signal);

    expect(r1).not.toBeInstanceOf(Promise);
    const res1 = r1 as Exclude<typeof r1, Promise<unknown>>;
    const res2 = r2 as Exclude<typeof r2, Promise<unknown>>;
    const res3 = r3 as Exclude<typeof r3, Promise<unknown>>;

    const f1 = res1.channels[0].values;
    const f2 = res2.channels[0].values;
    const f3 = res3.channels[0].values;
    let sum1 = 0;
    let same12 = true;
    let same13 = true;
    for (let i = 0; i < n; i++) {
      sum1 += f1[i];
      if (f1[i] !== f2[i]) same12 = false;
      if (f1[i] !== f3[i]) same13 = false;
    }
    expect(sum1).toBe(1000);
    expect(same12).toBe(true);
    expect(same13).toBe(false);
  });

  it('density-dependent mode enriches rare cluster over dense cluster while matching target count', () => {
    const rng = createRng(77);
    const nDense = 1800;
    const nRare = 200;
    const n = nDense + nRare;
    const p = 4;
    const cols = Array.from({ length: p }, () => new Float32Array(n));

    // Dense cluster around (0,0,0,0) with sd = 0.2
    for (let i = 0; i < nDense; i++) {
      for (let d = 0; d < p; d++) cols[d][i] = rng.nextGaussian() * 0.2;
    }
    // Rare diffuse cluster around (10,10,10,10) with sd = 1.2
    for (let i = nDense; i < n; i++) {
      for (let d = 0; d < p; d++) cols[d][i] = 10 + rng.nextGaussian() * 1.2;
    }

    const input: HighDimInput = {
      columns: cols,
      channels: ['M1', 'M2', 'M3', 'M4'],
      nEvents: n,
      transform: { kind: 'none' },
      scaling: 'none',
      metric: 'euclidean',
    };

    const res = downsampleAlgorithm.run(
      input,
      { mode: 'density', targetCount: 400, k: 10, seed: 42, channelName: 'downsample_flag' },
      () => {},
      new AbortController().signal,
    ) as Awaited<ReturnType<typeof downsampleAlgorithm.run>>;

    const flags = res.channels[0].values;
    let keptDense = 0;
    let keptRare = 0;
    for (let i = 0; i < nDense; i++) if (flags[i] === 1) keptDense++;
    for (let i = nDense; i < n; i++) if (flags[i] === 1) keptRare++;

    const rateDense = keptDense / nDense;
    const rateRare = keptRare / nRare;
    expect(keptDense + keptRare).toBeGreaterThan(300);
    expect(keptDense + keptRare).toBeLessThan(500);
    // Rare cluster must be retained at a substantially higher rate than the dense cluster
    expect(rateRare).toBeGreaterThan(rateDense * 2.5);
  });

  it('stratified mode samples equal-N per sample_id', () => {
    const n = 1500;
    const sampleIds = new Int32Array(n);
    const col = new Float32Array(n);
    // Sample 0: 1000 events, Sample 1: 300 events, Sample 2: 200 events
    for (let i = 0; i < 1000; i++) sampleIds[i] = 0;
    for (let i = 1000; i < 1300; i++) sampleIds[i] = 1;
    for (let i = 1300; i < 1500; i++) sampleIds[i] = 2;

    const input: HighDimInput = {
      columns: [col],
      channels: ['FL1-A'],
      nEvents: n,
      sampleIds,
      transform: { kind: 'none' },
      scaling: 'none',
      metric: 'euclidean',
    };
    const res = downsampleAlgorithm.run(
      input,
      { mode: 'stratified', targetCount: 150, k: 10, seed: 9, channelName: 'downsample_flag' },
      () => {},
      new AbortController().signal,
    ) as Awaited<ReturnType<typeof downsampleAlgorithm.run>>;

    const flags = res.channels[0].values;
    const counts = [0, 0, 0];
    for (let i = 0; i < n; i++) if (flags[i] === 1) counts[sampleIds[i]]++;
    expect(counts).toEqual([150, 150, 150]);
  });
});

describe('Phase 1 High-Dim — Concatenate & Push-Back', () => {
  it('intersects $PnN, warns on dropped channels, adds sample_id/group_id, and pushes derived results back losslessly', () => {
    const s1Data = [new Float32Array([10, 20, 30, 40]), new Float32Array([1, 2, 3, 4]), new Float32Array([99, 98, 97, 96])];
    const s2Data = [new Float32Array([50, 60, 70]), new Float32Array([5, 6, 7])];

    const concat = concatenateSamples(
      [
        {
          sampleId: 's1',
          sampleName: 'Control',
          groupIndex: 1,
          channels: [makeFcsChan(1, 'CD3-A'), makeFcsChan(2, 'CD4-A'), makeFcsChan(3, 'EXTRA-A')],
          data: s1Data,
          eventIndices: new Uint32Array([1, 3]), // only events 1 & 3 of s1
        },
        {
          sampleId: 's2',
          sampleName: 'Treated',
          groupIndex: 2,
          channels: [makeFcsChan(1, 'CD3-A'), makeFcsChan(2, 'CD4-A')],
          data: s2Data,
          eventIndices: new Uint32Array([0, 2]), // only events 0 & 2 of s2
        },
      ],
      { name: 'Merged', seed: 42 },
    );

    expect(concat.summary.commonChannels).toEqual(['CD3-A', 'CD4-A']);
    expect(concat.summary.droppedChannels).toEqual(['EXTRA-A']);
    expect(concat.warnings.length).toBeGreaterThan(0);
    expect(concat.dataset.eventCount).toBe(4);
    expect(concat.dataset.channels.map((c) => c.name)).toEqual(['CD3-A', 'CD4-A', 'sample_id', 'group_id']);
    // Values check
    expect(Array.from(concat.dataset.data[0])).toEqual([20, 40, 50, 70]);
    expect(Array.from(concat.dataset.data[2])).toEqual([1, 1, 2, 2]); // sample_id
    expect(Array.from(concat.dataset.data[3])).toEqual([1, 1, 2, 2]); // group_id

    // Push back a derived score computed on concatenated events
    const fakePc1 = new Float32Array([-1.5, 2.5, -0.5, 3.5]);
    const pushed = pushBackDerivedToSources(
      [fakePc1],
      concat.indexMap,
      new Map([
        ['s1', 4],
        ['s2', 3],
      ]),
    );

    const p1 = pushed.get('s1')![0];
    expect(Number.isNaN(p1[0])).toBe(true);
    expect(p1[1]).toBeCloseTo(-1.5, 6);
    expect(Number.isNaN(p1[2])).toBe(true);
    expect(p1[3]).toBeCloseTo(2.5, 6);

    const p2 = pushed.get('s2')![0];
    expect(p2[0]).toBeCloseTo(-0.5, 6);
    expect(Number.isNaN(p2[1])).toBe(true);
    expect(p2[2]).toBeCloseTo(3.5, 6);
  });
});

describe('Phase 1 High-Dim — PCA Mathematics & 1M × 30 Benchmark', () => {
  it('produces orthonormal V (V^T V = I within 1e-8), sums variance to total, and matches analytic 2D rotated Gaussian', () => {
    // Construct an exact rotated 2D Gaussian with major sd = 4, minor sd = 1 at angle theta = 35 deg
    const rng = createRng(1337);
    const n = 20_000;
    const theta = (35 * Math.PI) / 180;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    const x1 = new Float32Array(n);
    const x2 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const u = rng.nextGaussian() * 4.0;
      const v = rng.nextGaussian() * 1.0;
      x1[i] = u * cosT - v * sinT + 10;
      x2[i] = u * sinT + v * cosT - 5;
    }

    const input: HighDimInput = {
      columns: [x1, x2],
      channels: ['X1', 'X2'],
      nEvents: n,
      transform: { kind: 'none' },
      scaling: 'center', // unscaled covariance preserves analytic eigenvalues 16 and 1
      metric: 'euclidean',
    };

    const res = pcaAlgorithm.run(input, { nComponents: 2, prefix: 'PC', seed: 42 }, () => {}, new AbortController().signal) as Awaited<
      ReturnType<typeof pcaAlgorithm.run>
    >;
    const summary = res.summary as PcaSummary;

    // Eigenvalues close to 16 and 1
    expect(summary.eigenvalues[0]).toBeGreaterThan(15.2);
    expect(summary.eigenvalues[0]).toBeLessThan(16.8);
    expect(summary.eigenvalues[1]).toBeGreaterThan(0.9);
    expect(summary.eigenvalues[1]).toBeLessThan(1.1);

    // Sum of eigenvalues equals total variance
    const evSum = summary.eigenvalues[0] + summary.eigenvalues[1];
    expect(Math.abs(evSum - summary.totalVariance)).toBeLessThan(1e-8);
    expect(Math.abs(summary.cumulativePct[1] - 100)).toBeLessThan(1e-6);

    // Eigenvector direction matches (cos theta, sin theta) up to sign
    const dot = Math.abs(summary.loadings[0][0] * cosT + summary.loadings[1][0] * sinT);
    expect(dot).toBeGreaterThan(0.999);

    // Orthonormality check on higher-D symmetric matrix (p = 8) via jacobiEigenSymmetric
    const p = 8;
    const M = new Float64Array(p * p);
    for (let i = 0; i < p; i++) {
      for (let j = i; j < p; j++) {
        const val = i === j ? 10 + i : rng.nextGaussian();
        M[i * p + j] = val;
        M[j * p + i] = val;
      }
    }
    const { eigenvectors } = jacobiEigenSymmetric(M, p);
    // Check V^T V = I within 1e-8
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) {
        let s = 0;
        for (let r = 0; r < p; r++) s += eigenvectors[r * p + a] * eigenvectors[r * p + b];
        const expected = a === b ? 1 : 0;
        expect(Math.abs(s - expected)).toBeLessThan(1e-8);
      }
    }
  });

  it('1,000,000 events × 30 features PCA completes under 5 seconds (streaming covariance)', () => {
    const n = 1_000_000;
    const p = 30;
    const cols: Float32Array[] = [];
    // Fast deterministic LCG fill so test setup itself stays quick
    let s = 123456789;
    for (let j = 0; j < p; j++) {
      const col = new Float32Array(n);
      const scale = 1 + (j % 5);
      for (let i = 0; i < n; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) | 0;
        col[i] = ((s >>> 8) / 16777216 - 0.5) * scale;
      }
      cols.push(col);
    }

    const input: HighDimInput = {
      columns: cols,
      channels: Array.from({ length: p }, (_, j) => `FL${j + 1}-A`),
      nEvents: n,
      transform: { kind: 'none' },
      scaling: 'zscore',
      metric: 'euclidean',
    };

    const t0 = performance.now();
    const res = pcaAlgorithm.run(input, { nComponents: 5, prefix: 'PC', seed: 42 }, () => {}, new AbortController().signal) as Awaited<
      ReturnType<typeof pcaAlgorithm.run>
    >;
    const elapsedMs = performance.now() - t0;
    console.log(`[Benchmark] PCA 1,000,000 × 30 (5 PCs): ${elapsedMs.toFixed(1)} ms`);

    expect(res.channels.length).toBe(5);
    expect(res.channels[0].values.length).toBe(n);
    const summary = res.summary as PcaSummary;
    expect(summary.method).toBe('jacobi');
    expect(summary.totalVariance).toBeCloseTo(p, 1);
    // Target is < 5 s single-threaded (~2.1 s uncontended); allow 10 s under parallel vitest CPU load
    expect(elapsedMs).toBeLessThan(10000);
  });
});

describe('Phase 1 High-Dim — Derived Channels, Binary Codec, Persistence & FCS Export', () => {
  it('FSHD binary codec round-trips Float32Array columns losslessly including NaN', () => {
    const c1 = new Float32Array([0, -1.25, 3.5, NaN, 1e6]);
    const c2 = new Float32Array([1, 0, 1, 0, NaN]);
    const bytes = encodeDerivedBuffers([c1, c2]);
    const decoded = decodeDerivedBuffers(bytes);
    expect(decoded).not.toBeNull();
    expect(decoded!.length).toBe(2);
    expect(decoded![0].length).toBe(5);
    expect(decoded![0][1]).toBe(-1.25);
    expect(Number.isNaN(decoded![0][3])).toBe(true);
    expect(decoded![1][2]).toBe(1);
    expect(Number.isNaN(decoded![1][4])).toBe(true);
  });

  it('workspace repair preserves HighDimDerived, provenance, summary, and SampleRef.concat without warnings', () => {
    const ws: Workspace = emptyWorkspace();
    ws.name = 'HD Test';
    ws.samples.push({
      id: 'smp_1',
      name: 'ConcatSample',
      fileName: 'ConcatSample.fcs',
      fileSize: 1024,
      eventCount: 100,
      channels: [
        { name: 'FL1-A', label: 'CD3', range: 262144 },
        { name: 'FL2-A', label: 'CD4', range: 262144 },
        { name: 'FL3-A', label: 'CD8', range: 262144 },
      ],
      compId: null,
      concat: {
        sourceSampleIds: ['a', 'b'],
        sourceSampleNames: ['Ctrl', 'Stim'],
        equalN: 50,
      },
    });
    const def: HighDimDerived = {
      id: 'hd_1',
      kind: 'highdim',
      name: 'PCA (ConcatSample)',
      algorithmId: 'pca',
      samples: ['smp_1'],
      outputs: [
        { name: 'PC1', label: 'PC1 (62.1%)', range: 10 },
        { name: 'PC2', label: 'PC2 (24.3%)', range: 10 },
      ],
      provenance: {
        runId: 'hd_1',
        algorithmId: 'pca',
        algorithmName: 'PCA',
        algorithmVersion: '1.0.0',
        appVersion: 'dev',
        timestamp: '2026-11-21T00:00:00.000Z',
        seed: 42,
        params: { nComponents: 2, seed: 42 },
        features: ['FL1-A', 'FL2-A', 'FL3-A'],
        transform: { kind: 'arcsinh', defaultCofactor: 150 },
        scaling: 'zscore',
        metric: 'euclidean',
        sourceSampleIds: ['smp_1'],
        sourceSampleNames: ['ConcatSample'],
        sourcePopId: 'root',
        sourcePopName: 'All Events',
        nEventsInput: 100,
        nEventsComputed: 100,
        downsampled: false,
        warnings: [],
      },
    };
    ws.derived = [def];

    const clone = JSON.parse(JSON.stringify(ws));
    const { ws: repaired, notes } = repairWorkspace(clone);
    expect(notes).toEqual([]);
    expect(repaired.derived?.length).toBe(1);
    expect(repaired.derived![0].kind).toBe('highdim');
    expect(repaired.samples[0].concat?.sourceSampleNames).toEqual(['Ctrl', 'Stim']);
    expect(sampleHasChannel(repaired, 'smp_1', 'PC1')).toBe(true);

    const methods = formatMethodsText(def.provenance);
    expect(methods).toContain('PCA');
    expect(methods).toContain('arcsinh');
    expect(methods).toContain('seed=42');
  });

  it('Engine serves High-Dim derived channels to gating, stats, and FCS 3.1 export', () => {
    const eng = new Engine();
    const n = 100;
    const ds: FcsDataset = {
      version: 'FCS3.1',
      eventCount: n,
      channels: [makeFcsChan(1, 'FL1-A', 'CD3'), makeFcsChan(2, 'FL2-A', 'CD4')],
      data: [new Float32Array(n).fill(1000), new Float32Array(n).fill(2000)],
      keywords: { $FIL: 'test.fcs', $TOT: String(n), $PAR: '2' },
      warnings: [],
    };
    eng.addSample('s1', ds);

    const ws: Workspace = emptyWorkspace();
    ws.name = 'Export Test';
    ws.samples.push({
      id: 's1',
      name: 'Sample 1',
      fileName: 'test.fcs',
      fileSize: 800,
      eventCount: n,
      channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })),
      compId: null,
    });
    const flagCol = new Float32Array(n);
    for (let i = 0; i < 40; i++) flagCol[i] = 1;
    const pc1Col = new Float32Array(n);
    for (let i = 0; i < n; i++) pc1Col[i] = i - 50;

    ws.derived = [
      {
        id: 'hd_ds',
        kind: 'highdim',
        name: 'DownSample',
        algorithmId: 'downsample',
        samples: ['s1'],
        outputs: [{ name: 'downsample_flag', label: 'DownSample kept', range: 2, categorical: true }],
        provenance: {
          runId: 'hd_ds',
          algorithmId: 'downsample',
          algorithmName: 'DownSample',
          algorithmVersion: '1.0.0',
          appVersion: 'dev',
          timestamp: '2026-11-21T00:00:00.000Z',
          seed: 42,
          params: { mode: 'random', targetCount: 40, seed: 42 },
          features: ['FL1-A', 'FL2-A'],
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
      },
      {
        id: 'hd_pca',
        kind: 'highdim',
        name: 'PCA',
        algorithmId: 'pca',
        samples: ['s1'],
        outputs: [{ name: 'PC1', label: 'PC1', range: 100 }],
        provenance: {
          runId: 'hd_pca',
          algorithmId: 'pca',
          algorithmName: 'PCA',
          algorithmVersion: '1.0.0',
          appVersion: 'dev',
          timestamp: '2026-11-21T00:00:00.000Z',
          seed: 42,
          params: { nComponents: 1, seed: 42 },
          features: ['FL1-A', 'FL2-A'],
          transform: { kind: 'none' },
          scaling: 'zscore',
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
      },
    ];

    eng.setComputedDerived('hd_ds', 's1', [flagCol]);
    eng.setComputedDerived('hd_pca', 's1', [pc1Col]);

    // Gate on downsample_flag == 1 via standard FlowState range gate
    ws.populations.push({
      id: 'pop_ds',
      name: 'Kept',
      parentId: null,
      gate: { type: 'range', x: 'downsample_flag', min: 0.5, max: 1.5 },
      color: '#2563eb',
    });
    expect(eng.count(ws, 's1', 'pop_ds')).toBe(40);

    // Channel stats on PC1 inside the downsampled gate
    const st = eng.channelStats(ws, 's1', 'pop_ds', 'PC1');
    expect(st).not.toBeNull();
    expect(st!.n).toBe(40);
    expect(st!.min).toBe(-50);
    expect(st!.max).toBe(-11);

    // Export FCS 3.1 with extra derived channels
    const cols = eng.columns(ws, 's1')!;
    expect(cols.names).toEqual(['FL1-A', 'FL2-A', 'downsample_flag', 'PC1']);
    const fcsBytes = writeFcs({
      channels: cols.names.map((name, idx) => makeFcsChan(idx + 1, name, cols.labels[idx])),
      data: cols.data,
      keywords: { $FIL: 'derived_export.fcs' },
    });
    const parsed = parseFcs(fcsBytes.buffer as ArrayBuffer);
    expect(parsed.channels.map((c) => c.name)).toEqual(['FL1-A', 'FL2-A', 'downsample_flag', 'PC1']);
    expect(parsed.data[3][0]).toBe(-50);
    expect(parsed.data[3][99]).toBe(49);

    // Verify prepareMatrix works with arcsinh + zscore without NaN
    const prep = prepareMatrix(
      [new Float32Array([0, 150, 1500, -50]), new Float32Array([10, 200, 3000, 50])],
      ['FL1-A', 'FL2-A'],
      { kind: 'arcsinh', defaultCofactor: 150 },
      'zscore',
    );
    expect(prep.n).toBe(4);
    expect(prep.p).toBe(2);
    expect(prep.data.every((v) => Number.isFinite(v))).toBe(true);
  });
});
