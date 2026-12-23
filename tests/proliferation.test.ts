// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Unit, seeded synthetic recovery, identity, edge-case, and FCS integration
// tests for the CFSE / CellTrace Violet proliferation modelling module.

import { describe, expect, it } from 'vitest';
import {
  buildDesignMatrix,
  computeControlStats,
  computeExpectedCounts,
  erf,
  erfc,
  gaussianBinIntegral,
  LOG10_2,
  normalCdf,
  peakCenter,
  peakSigma,
  prepareHistogram,
} from '../src/proliferation/model';
import { weightedNnls } from '../src/proliferation/nnls';
import { computeProliferationIndices } from '../src/proliferation/indices';
import { createSeededRng, fitProliferation, nelderMead, runParametricBootstrap } from '../src/proliferation/fit';
import { parseFcs } from '../src/core/fcs';
import { Engine } from '../src/core/engine';
import { emptyWorkspace } from '../src/core/model';
import { SvgPainter } from '../src/render/painter';
import { buildPdf, PdfPainter } from '../src/render/pdf';
import { buildProlifPanel, newProlifItem, renderProlifPanel } from '../src/render/prolifPanel';
import { buildFcs } from './fcsBuilder';

/** Seeded Box-Muller standard normal draw. */
function makeNormalSampler(seed: number): () => number {
  const rng = createSeededRng(seed);
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rng();
    while (v <= 1e-12) v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    const theta = 2 * Math.PI * v;
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
}

/** Generate linear fluorescence values v_k = 10^x_k from a Gaussian mixture in log10 space. */
function simulateMixture(
  mu0: number,
  sigma0: number,
  counts: number[],
  seed: number,
  s = 0,
): Float64Array {
  const randn = makeNormalSampler(seed);
  const total = counts.reduce((a, b) => a + b, 0);
  const out = new Float64Array(total);
  let idx = 0;
  for (let i = 0; i < counts.length; i++) {
    const mu = peakCenter(mu0, i);
    const sig = peakSigma(sigma0, s, i, s > 0 ? 'growing' : 'common');
    for (let k = 0; k < counts[i]; k++) {
      const x = mu + sig * randn();
      out[idx++] = Math.pow(10, x);
    }
  }
  return out;
}

describe('Proliferation — 8a: Mathematical primitives', () => {
  it('evaluates Cody erf / erfc / Phi(z) to < 1e-12 accuracy across [-8, 8]', () => {
    // High-precision reference values from Wolfram / NIST DLMF
    const refs: [number, number][] = [
      [-6.0, 9.865876450376946e-10],
      [-3.0, 0.0013498980316300946],
      [-2.0, 0.02275013194817921],
      [-1.0, 0.15865525393145707],
      [-0.5, 0.3085375387259869],
      [0.0, 0.5],
      [0.5, 0.6914624612740131],
      [1.0, 0.8413447460685429],
      [2.0, 0.9772498680518208],
      [3.0, 0.9986501019683699],
      [6.0, 0.9999999990134123],
    ];
    for (const [z, expected] of refs) {
      expect(Math.abs(normalCdf(z) - expected)).toBeLessThan(1e-12);
    }
    // Symmetry identities: erf(-x) = -erf(x), erf(x) + erfc(x) = 1
    for (const x of [0.1, 0.46875, 1.5, 3.9, 5.5]) {
      expect(Math.abs(erf(-x) + erf(x))).toBeLessThan(1e-15);
      expect(Math.abs(erf(x) + erfc(x) - 1)).toBeLessThan(1e-14);
    }
    // Bin integrals partition total probability mass to 1
    const B = 400;
    const lo = -2;
    const hi = 6;
    const dx = (hi - lo) / B;
    let sum = 0;
    for (let b = 0; b < B; b++) {
      sum += gaussianBinIntegral(lo + b * dx, lo + (b + 1) * dx, 2.3, 0.15);
    }
    expect(Math.abs(sum - 1)).toBeLessThan(1e-12);
  });

  it('solves Lawson-Hanson weighted NNLS accurately on known active and unconstrained problems', () => {
    // Unconstrained positive solution: M = [[1, 0], [0, 2], [1, 1]], true x = [3, 4]
    const M1 = new Float64Array([1, 0, 0, 2, 1, 1]);
    const y1 = new Float64Array([3, 8, 7]);
    const r1 = weightedNnls(M1, 3, 2, y1);
    expect(r1.x[0]).toBeCloseTo(3, 10);
    expect(r1.x[1]).toBeCloseTo(4, 10);
    expect(r1.residualNormSq).toBeLessThan(1e-20);

    // Active constraint: unconstrained LS gives x = [2, -5], NNLS must clamp x[1] = 0
    const M2 = new Float64Array([1, 0, 0, 1, 1, 1]);
    const y2 = new Float64Array([2, -5, -3]);
    const r2 = weightedNnls(M2, 3, 2, y2);
    expect(r2.x[0]).toBeGreaterThanOrEqual(0);
    expect(r2.x[1]).toBe(0);
    // With x[1] = 0, minimizing (x0 - 2)^2 + (-5)^2 + (x0 + 3)^2 => x0 = -0.5 -> clamped to 0
    expect(r2.x[0]).toBe(0);

    // Active constraint with one positive and one zero variable:
    // min (x0 - 4)^2 + (x1 + 2)^2 + (x0 + x1 - 4)^2 => x1 = 0, x0 = 4
    const M3 = new Float64Array([1, 0, 0, 1, 1, 1]);
    const y3 = new Float64Array([4, -2, 4]);
    const r3 = weightedNnls(M3, 3, 2, y3);
    expect(r3.x[0]).toBeCloseTo(4, 10);
    expect(r3.x[1]).toBe(0);

    // Weighted NNLS respects row weights
    const M4 = new Float64Array([1, 1]);
    const y4 = new Float64Array([10, 20]);
    const w4 = new Float64Array([3, 1]); // weighted average = (3*10 + 1*20) / 4 = 12.5
    const r4 = weightedNnls(M4, 2, 1, y4, w4);
    expect(r4.x[0]).toBeCloseTo(12.5, 10);
  });

  it('minimizes the 2D Rosenbrock function with Nelder-Mead', () => {
    const rosenbrock = ([x, y]: number[]) => (1 - x) ** 2 + 100 * (y - x * x) ** 2;
    const res = nelderMead(rosenbrock, [-1.2, 1.0], {
      step: [0.2, 0.2],
      maxEval: 1500,
      fTol: 1e-12,
      xTol: 1e-9,
    });
    expect(Math.abs(res.x[0] - 1)).toBeLessThan(1e-4);
    expect(Math.abs(res.x[1] - 1)).toBeLessThan(1e-4);
    expect(res.fx).toBeLessThan(1e-8);
  });
});

describe('Proliferation — 8b: Seeded synthetic recovery', () => {
  it('recovers mu_0, sigma_0, per-generation N_i, DI, and %Divided within spec tolerances', () => {
    const trueMu0 = 4.0;
    const trueSigma = 0.07;
    const trueN = [2000, 1500, 1800, 2200, 1600, 900, 400];
    const G = trueN.length;
    const values = simulateMixture(trueMu0, trueSigma, trueN, 20260401);

    const truth = computeProliferationIndices(
      trueN,
      trueN.map((_, i) => peakCenter(trueMu0, i)),
      trueN.map(() => trueSigma),
    );

    const fit = fitProliferation(values, {
      generations: G,
      widthMode: 'common',
      bins: 256,
    });

    expect(fit.ok).toBe(true);
    expect(fit.unreliable).toBe(false);
    expect(Math.abs(fit.params.mu0 - trueMu0)).toBeLessThan(0.01);
    expect(Math.abs(fit.params.sigma0 - trueSigma)).toBeLessThan(0.01);
    for (let i = 0; i < G; i++) {
      const tol = Math.max(0.15 * trueN[i], 60);
      expect(Math.abs(fit.params.areas[i] - trueN[i])).toBeLessThan(tol);
    }
    expect(Math.abs(fit.indices.divisionIndex - truth.divisionIndex)).toBeLessThan(0.1);
    expect(Math.abs(fit.indices.percentDivided - truth.percentDivided)).toBeLessThan(3.0);
    expect(fit.r2).toBeGreaterThan(0.95);
    expect(fit.chi2Red).toBeLessThan(2.5);
  });

  it('recovers growing peak width mode with partitioning noise s > 0', () => {
    const trueMu0 = 4.2;
    const trueSigma0 = 0.05;
    const trueS = 0.025;
    const trueN = [2500, 2000, 2200, 1800, 1200, 600];
    const values = simulateMixture(trueMu0, trueSigma0, trueN, 133701, trueS);

    const fit = fitProliferation(values, {
      generations: trueN.length,
      widthMode: 'growing',
      bins: 256,
    });
    expect(fit.ok).toBe(true);
    expect(Math.abs(fit.params.mu0 - trueMu0)).toBeLessThan(0.015);
    expect(Math.abs(fit.params.sigma0 - trueSigma0)).toBeLessThan(0.015);
    expect(Math.abs(fit.params.s - trueS)).toBeLessThan(0.015);
  });
});

describe('Proliferation — 8c: Heavy-overlap case (sigma = 0.11)', () => {
  it('recovers Division Index within 0.2 of truth under heavy peak overlap', () => {
    const trueMu0 = 4.0;
    const trueSigma = 0.11;
    const trueN = [2000, 1500, 1800, 2200, 1600, 900, 400];
    const values = simulateMixture(trueMu0, trueSigma, trueN, 987654);

    const truth = computeProliferationIndices(
      trueN,
      trueN.map((_, i) => peakCenter(trueMu0, i)),
      trueN.map(() => trueSigma),
    );

    const fit = fitProliferation(values, {
      generations: trueN.length,
      widthMode: 'common',
      bins: 256,
    });

    expect(fit.ok).toBe(true);
    expect(Math.abs(fit.indices.divisionIndex - truth.divisionIndex)).toBeLessThan(0.2);
  });
});

describe('Proliferation — 8d: Undivided-only sample', () => {
  it('yields DI ~ 0 and %Divided < 2 for an undivided sample', () => {
    const values = simulateMixture(4.1, 0.06, [6000], 555123);
    const fit = fitProliferation(values, {
      generations: 6,
      widthMode: 'common',
      bins: 256,
    });

    expect(fit.ok).toBe(true);
    expect(fit.indices.divisionIndex).toBeLessThan(0.05);
    expect(fit.indices.percentDivided).toBeLessThan(2.0);
  });
});

describe('Proliferation — 8e: Roederer (2011) index identities', () => {
  it('satisfies exact algebraic identities on random non-negative N_i vectors', () => {
    const rng = createSeededRng(424242);
    for (let trial = 0; trial < 50; trial++) {
      const G = 3 + Math.floor(rng() * 10);
      const areas: number[] = [];
      for (let i = 0; i < G; i++) {
        areas.push(rng() < 0.2 ? 0 : rng() * 3000);
      }
      // Ensure at least one cell in trial
      if (!areas.some((a) => a > 0)) areas[0] = 500;
      const mus = areas.map((_, i) => peakCenter(4.0, i));
      const sigs = areas.map(() => 0.06);
      const idx = computeProliferationIndices(areas, mus, sigs);

      expect(idx.expansionIndex).toBeGreaterThanOrEqual(1 - 1e-12);
      const anyDivided = areas.slice(1).some((a) => a > 0);
      if (anyDivided) {
        expect(idx.divisionIndex).toBeGreaterThan(0);
        expect(idx.replicationIndex).toBeGreaterThanOrEqual(1 - 1e-12);
        expect(idx.divisionIndex).toBeCloseTo(idx.proliferationIndex * (idx.percentDivided / 100), 10);
      } else {
        expect(idx.divisionIndex).toBe(0);
        expect(idx.percentDivided).toBe(0);
        expect(Number.isNaN(idx.proliferationIndex)).toBe(true);
        expect(idx.reasons.proliferationIndex).toBeTruthy();
        expect(Number.isNaN(idx.replicationIndex)).toBe(true);
        expect(idx.reasons.replicationIndex).toBeTruthy();
      }
    }

    // All-zero vector guards every denominator with explicit reasons
    const zeroIdx = computeProliferationIndices([0, 0, 0, 0], [4, 3.7, 3.4, 3.1], [0.06, 0.06, 0.06, 0.06]);
    expect(Number.isNaN(zeroIdx.divisionIndex)).toBe(true);
    expect(Number.isNaN(zeroIdx.percentDivided)).toBe(true);
    expect(Number.isNaN(zeroIdx.proliferationIndex)).toBe(true);
    expect(Number.isNaN(zeroIdx.expansionIndex)).toBe(true);
    expect(Number.isNaN(zeroIdx.replicationIndex)).toBe(true);
    expect(Number.isNaN(zeroIdx.percentDividing)).toBe(true);
    expect(zeroIdx.reasons.divisionIndex).toBeTruthy();
    expect(zeroIdx.reasons.percentDividing).toBeTruthy();
  });
});

describe('Proliferation — 8f: Edge cases, controls, dynamic range, Auto-G BIC, bootstrap & FCS $PnE', () => {
  it('handles empty gate cleanly', () => {
    const fit = fitProliferation([]);
    expect(fit.ok).toBe(false);
    expect(fit.unreliable).toBe(true);
    expect(fit.warnings.some((w) => w.code === 'empty_gate')).toBe(true);
    expect(Number.isNaN(fit.indices.divisionIndex)).toBe(true);
  });

  it('warns on < 500 events and still produces a finite fit', () => {
    const values = simulateMixture(4.0, 0.065, [120, 100, 80, 50], 777);
    const fit = fitProliferation(values, { generations: 4 });
    expect(fit.ok).toBe(true);
    expect(fit.warnings.some((w) => w.code === 'few_events')).toBe(true);
    expect(Number.isFinite(fit.indices.divisionIndex)).toBe(true);
  });

  it('excludes values <= 0 and reports the exact excluded count', () => {
    const good = simulateMixture(4.0, 0.06, [800, 600, 500], 888);
    const mixed = new Float64Array(good.length + 25);
    mixed.set(good, 0);
    for (let i = 0; i < 15; i++) mixed[good.length + i] = -10 * i;
    for (let i = 15; i < 20; i++) mixed[good.length + i] = 0;
    for (let i = 20; i < 25; i++) mixed[good.length + i] = NaN;

    const fit = fitProliferation(mixed, { generations: 4 });
    expect(fit.ok).toBe(true);
    expect(fit.histogram.nExcludedNonPositive).toBe(25);
    expect(fit.warnings.some((w) => w.code === 'non_positive_excluded')).toBe(true);

    const allNeg = fitProliferation([-5, 0, -100, NaN]);
    expect(allNeg.ok).toBe(false);
    expect(allNeg.histogram.nExcludedNonPositive).toBe(4);
  });

  it('handles all identical event values without crashing or returning NaN parameters', () => {
    const identical = new Float64Array(800).fill(10000);
    const fit = fitProliferation(identical, { generations: 5 });
    expect(fit.ok).toBe(true);
    expect(fit.unreliable).toBe(true);
    expect(fit.warnings.some((w) => w.code === 'identical_values')).toBe(true);
    expect(Number.isFinite(fit.params.mu0)).toBe(true);
    expect(Number.isFinite(fit.params.sigma0)).toBe(true);
  });

  it('supports undivided control initialization and lock generation 0', () => {
    const ctrlVals = simulateMixture(4.05, 0.065, [3000], 10101);
    const ctrl = computeControlStats(ctrlVals);
    expect(Math.abs(ctrl.mu - 4.05)).toBeLessThan(0.01);
    expect(Math.abs(ctrl.sigma - 0.065)).toBeLessThan(0.01);

    const sampleVals = simulateMixture(4.05, 0.065, [1500, 1400, 1600, 1000, 500], 20202);
    const fit = fitProliferation(sampleVals, {
      generations: 5,
      control: ctrl,
      lockGen0: true,
    });
    expect(fit.ok).toBe(true);
    expect(fit.params.gen0Locked).toBe(true);
    expect(fit.params.mu0).toBe(ctrl.mu);
    expect(fit.params.sigma0).toBe(ctrl.sigma);
  });

  it('enforces background floor dynamic range limit and warns when G exceeds range', () => {
    const values = simulateMixture(4.0, 0.06, [1200, 1000, 1100, 900, 600], 30303);
    // With mu0 ~ 4.0, sigma0 ~ 0.06, x_bg = 3.0 => span = 0.94 => floor(0.94/0.30103) + 1 = 4 generations max
    const fit = fitProliferation(values, {
      generations: 10,
      backgroundFloor: 3.0,
    });
    expect(fit.ok).toBe(true);
    expect(fit.params.generations).toBeLessThanOrEqual(4);
    expect(fit.warnings.some((w) => w.code === 'dynamic_range_limited')).toBe(true);
    const lastMu = fit.params.mu[fit.params.generations - 1];
    expect(lastMu).toBeGreaterThanOrEqual(3.0);
  });

  it('selects G automatically via BIC and populates the BIC comparison table', () => {
    const values = simulateMixture(4.0, 0.06, [1800, 1400, 1600, 1200, 700], 40404);
    const fit = fitProliferation(values, {
      autoG: true,
      maxGenerations: 9,
      widthMode: 'common',
    });
    expect(fit.ok).toBe(true);
    expect(fit.bicTable).toBeDefined();
    expect(fit.bicTable!.length).toBe(7); // G = 3..9
    const minBic = Math.min(...fit.bicTable!.map((r) => r.bic));
    expect(fit.bic).toBeCloseTo(minBic, 8);
    expect(fit.params.generations).toBeGreaterThanOrEqual(5);
    expect(fit.params.generations).toBeLessThanOrEqual(7);
  });

  it('computes parametric bootstrap confidence intervals around point estimates', () => {
    const values = simulateMixture(4.0, 0.065, [1500, 1200, 1400, 1000, 500], 50505);
    const fit = fitProliferation(values, { generations: 5 });
    expect(fit.ok).toBe(true);

    const ci = runParametricBootstrap({
      edges: fit.histogram.edges,
      expected: fit.expected,
      generations: fit.params.generations,
      widthMode: fit.params.widthMode,
      gen0Locked: fit.params.gen0Locked,
      mu0: fit.params.mu0,
      sigma0: fit.params.sigma0,
      s: fit.params.s,
      muInit: fit.muInit,
      sigmaInit: fit.sigmaInit,
      initSource: fit.initSource,
      replicates: 30,
      seed: 1234,
    });

    expect(ci.successful).toBe(30);
    expect(ci.divisionIndex.low).toBeLessThanOrEqual(fit.indices.divisionIndex + 0.05);
    expect(ci.divisionIndex.high).toBeGreaterThanOrEqual(fit.indices.divisionIndex - 0.05);
    expect(ci.percentDivided.low).toBeLessThan(ci.percentDivided.high);
    expect(ci.proliferationIndex.low).toBeLessThan(ci.proliferationIndex.high);
  });

  it('reuses FlowState $PnE log-to-linear conversion cleanly on integer log-amplified FCS files', () => {
    // Construct a 16-bit integer FCS file with $P1E = 4,1 and $P1R = 1024 (4 decades, 1..10^4)
    const trueMu0 = 3.6;
    const trueSigma = 0.065;
    const trueN = [1200, 1000, 1200, 900, 500];
    const linVals = simulateMixture(trueMu0, trueSigma, trueN, 60606);
    // Encode into integer channel values: ch = round((log10(v) / 4) * 1024)
    const encoded: number[] = [];
    for (let i = 0; i < linVals.length; i++) {
      const ch = Math.round((Math.log10(linVals[i]) / 4) * 1024);
      encoded.push(Math.max(0, Math.min(1023, ch)));
    }
    const bytes = buildFcs({
      datatype: 'I',
      pars: [{ name: 'CFSE-A', s: 'CFSE', range: 1024, bits: 16, e: '4,1' }],
      data: [encoded],
    });
    const ds = parseFcs(new Uint8Array(bytes).buffer);
    // FlowState's parser linearizes $PnE integer values into ds.data[0]
    const fit = fitProliferation(ds.data[0], { generations: 5, widthMode: 'common' });
    expect(fit.ok).toBe(true);
    expect(Math.abs(fit.params.mu0 - trueMu0)).toBeLessThan(0.02);
    expect(Math.abs(fit.params.sigma0 - trueSigma)).toBeLessThan(0.015);
  });

  it('keeps design matrix and expected counts consistent with histogram mass', () => {
    const values = simulateMixture(3.8, 0.06, [1000, 1000, 1000], 70707);
    const hist = prepareHistogram(values, { bins: 128 });
    const M = buildDesignMatrix(hist.edges, hist.binCount, 3.8, 0.06, 0, 3, 'common');
    const exp = computeExpectedCounts(M, hist.binCount, 3, [1000, 1000, 1000]);
    let sum = 0;
    for (let b = 0; b < hist.binCount; b++) sum += exp[b];
    expect(sum).toBeGreaterThan(2950);
    expect(sum).toBeLessThanOrEqual(3000.1);
    expect(LOG10_2).toBeCloseTo(0.30103, 5);
  });

  it('integrates proliferation statistics cleanly through FlowState Engine and Statistics columns', () => {
    const trueN = [1800, 1400, 1600, 1000, 500];
    const linVals = simulateMixture(4.1, 0.06, trueN, 80808);
    const bytes = buildFcs({
      datatype: 'F',
      pars: [{ name: 'CFSE-A', s: 'CFSE', range: 262144, bits: 32, e: '0,0' }],
      data: [Array.from(linVals)],
    });
    const ds = parseFcs(new Uint8Array(bytes).buffer);
    const eng = new Engine();
    eng.addSample('smp_prolif', ds);

    const ws = emptyWorkspace();
    ws.samples.push({
      id: 'smp_prolif',
      name: 'Stimulated',
      fileName: 'stim.fcs',
      fileSize: bytes.byteLength,
      eventCount: ds.eventCount,
      channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })),
      compId: null,
    });
    ws.proliferation = {
      population: 'root',
      channel: 'CFSE-A',
      generations: 5,
      autoG: false,
      widthMode: 'common',
      bins: 256,
      lockGen0: false,
      bgMode: 'none',
    };

    const fit = eng.proliferation(ws, 'smp_prolif', 'root', 'CFSE-A');
    expect(fit?.ok).toBe(true);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifDI', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.divisionIndex, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifPctDivided', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.percentDivided, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifPI', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.proliferationIndex, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifEI', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.expansionIndex, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifRI', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.replicationIndex, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifPctDividing', channel: 'CFSE-A' })).toBeCloseTo(fit!.indices.percentDividing, 10);
    expect(eng.stat(ws, 'smp_prolif', { population: 'root', stat: 'prolifGenCount', channel: 'CFSE-A', prolifGen: 0 })).toBeCloseTo(fit!.params.areas[0], 6);
  });

  it('renders ProlifPanel cleanly to FlowState SvgPainter and PdfPainter', () => {
    const linVals = simulateMixture(4.0, 0.06, [1200, 1100, 1000, 700, 300], 90909);
    const fit = fitProliferation(linVals, { generations: 5 });
    expect(fit.ok).toBe(true);

    const panel = buildProlifPanel(fit, {
      title: 'Stimulated — All Events',
      xTitle: 'CFSE-A (log10)',
      backgroundFloor: 2.2,
      source: 'Test panel',
    });
    const item = newProlifItem(panel, 0, 0, 420, 300, 8);
    const ws = emptyWorkspace();
    const eng = new Engine();
    const env = {
      ws,
      engine: eng,
      activeSampleId: null,
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => null as unknown as HTMLCanvasElement,
    };

    const svg = new SvgPainter('pr');
    renderProlifPanel(svg, item, env);
    const svgOut = svg.toString();
    expect(svgOut).toContain('Verify against raw data / another tool.');
    expect(svgOut).toContain('G0');
    expect(svgOut).toContain('Resid.');

    const pdf = new PdfPainter(420, 300);
    renderProlifPanel(pdf, item, env);
    const pdfBytes = buildPdf([pdf], { title: 'Proliferation' });
    expect(pdfBytes.byteLength).toBeGreaterThan(500);
  });
});
