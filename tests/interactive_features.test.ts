// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic seeded unit tests for:
// 1. Compensation sliders math, partial-channel recomputation, condition guard, stepping & undo coalescing
// 2. Drag-to-rescale axes (pan, cursor-anchored zoom, min/max clamps, logicle W, log space, numeric sync)
// 3. Proliferation plot rendering & editable contiguous generation gates (bisection, contiguity, drag,
//    control guide, synthetic recovery & Roederer identities)

import { describe, expect, it } from 'vitest';
import {
  clampCompPct,
  compensate,
  compensateChannels,
  invertMatrixChecked,
  snapCompPctFromTrack,
  stepCompFine,
  stepCompKey,
  stepCompTrackClick,
} from '../src/core/compensation';
import {
  axisDragStateFrom,
  axisVisibleRawBounds,
  dragAxisEdge,
  dragLogicleW,
  isInLogicleZeroRegion,
  panAxis,
  zoomAxis,
} from '../src/core/axisDrag';
import { Engine, engine } from '../src/core/engine';
import { emptyWorkspace } from '../src/core/model';
import { applies } from '../src/core/scope';
import { makeScale, type BaseScaleDef } from '../src/core/transforms';
import { fitProliferation } from '../src/proliferation/fit';
import {
  buildGenerationGatesFromControlG0,
  cascadeGenerationGatesFromG0,
  computeControlGuide,
  computeGenerationBoundaries,
  computeGenerationGateDefs,
  computeIndicesFromGateCounts,
  fitControlPeakModel,
  MIN_GEN_GATE_WIDTH_DECADE,
  moveGenerationBoundary,
  solveGenerationBoundary,
} from '../src/proliferation/gates';
import { computeProliferationIndices } from '../src/proliferation/indices';
import { computeControlStats, LOG10_2 } from '../src/proliferation/model';
import { SvgPainter } from '../src/render/painter';
import { renderPlot } from '../src/render/plot';
import { clearAllGates, newPlotItem, useStore } from '../src/state/store';
import {
  addProlifControlAndStimPlots,
  dragProlifBoundary,
  findControlG0Gate,
  findProlifGenGates,
  syncControlG0AndGenerations,
} from '../src/ui/prolifGateOps';

// Deterministic Mulberry32 PRNG + Box-Muller Gaussian
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormal(seed: number): () => number {
  const rand = mulberry32(seed);
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rand();
    v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    const th = 2 * Math.PI * v;
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
}

function matMul(A: number[][], B: number[][]): number[][] {
  const n = A.length;
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => {
      let s = 0;
      for (let k = 0; k < n; k++) s += A[i][k] * B[k][j];
      return s;
    }),
  );
}

// ============================================================================
// 1. COMPENSATION SLIDERS
// ============================================================================

describe('Compensation sliders math & stepping', () => {
  it('Gauss-Jordan inverse matches identity within 1e-12 for 3x3 and 6x6 spillover matrices', () => {
    const S3 = [
      [1.0, 0.24, 0.03],
      [0.08, 1.0, 0.19],
      [0.01, 0.11, 1.0],
    ];
    const { inv: inv3, cond: c3 } = invertMatrixChecked(S3);
    expect(c3).toBeLessThan(10);
    const prod3 = matMul(S3, inv3);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        expect(Math.abs(prod3[i][j] - (i === j ? 1 : 0))).toBeLessThan(1e-12);
      }
    }

    const S6 = [
      [1.0, 0.22, 0.05, 0.01, 0.02, 0.0],
      [0.06, 1.0, 0.31, 0.09, 0.01, 0.02],
      [0.02, 0.12, 1.0, 0.27, 0.05, 0.01],
      [0.0, 0.03, 0.15, 1.0, 0.19, 0.04],
      [0.01, 0.02, 0.04, 0.11, 1.0, 0.25],
      [0.0, 0.01, 0.01, 0.03, 0.14, 1.0],
    ];
    const { inv: inv6, cond: c6 } = invertMatrixChecked(S6);
    expect(c6).toBeLessThan(20);
    const prod6 = matMul(S6, inv6);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        expect(Math.abs(prod6[i][j] - (i === j ? 1 : 0))).toBeLessThan(1e-12);
      }
    }
  });

  it('c = r * S^-1 round-trips back to raw r within 1e-5 in Float32', () => {
    const S = [
      [1, 0.35, 0.08],
      [0.12, 1, 0.28],
      [0.02, 0.15, 1],
    ];
    const rand = mulberry32(42);
    const nEv = 500;
    const raw = Array.from({ length: 3 }, () => {
      const a = new Float32Array(nEv);
      for (let e = 0; e < nEv; e++) a[e] = (rand() - 0.1) * 50000;
      return a;
    });
    const comp = compensate(raw, [0, 1, 2], S);
    // Multiply back by S: comp * S ≈ raw
    for (let e = 0; e < nEv; e++) {
      for (let j = 0; j < 3; j++) {
        let recon = 0;
        for (let k = 0; k < 3; k++) recon += comp[k][e] * S[k][j];
        const rel = Math.abs(recon - raw[j][e]) / Math.max(1, Math.abs(raw[j][e]));
        expect(rel).toBeLessThan(1e-5);
      }
    }
  });

  it('partial-channel recompute after single-element edit matches full compensate() within 1e-6', () => {
    const S = [
      [1, 0.18, 0.04, 0.01],
      [0.05, 1, 0.25, 0.06],
      [0.01, 0.09, 1, 0.22],
      [0.0, 0.02, 0.07, 1],
    ];
    // Simulate a slider changing S[0][1] from 18% to 31.42%
    const edited = S.map((r) => r.slice());
    edited[0][1] = 0.3142;

    const rand = mulberry32(1337);
    const nEv = 1000;
    const raw = Array.from({ length: 5 }, () => {
      const a = new Float32Array(nEv);
      for (let e = 0; e < nEv; e++) a[e] = rand() * 100000;
      return a;
    });
    // Matrix channels are indices [1, 2, 3, 4] (index 0 is FSC-A)
    const idx = [1, 2, 3, 4];
    const full = compensate(raw, idx, edited);
    // Only recompute plotted channels X=0 (raw col 1) and Y=1 (raw col 2)
    const partial = compensateChannels(raw, idx, edited, [0, 1]);
    expect(partial.channels.size).toBe(2);
    expect(partial.channels.has(1)).toBe(true);
    expect(partial.channels.has(2)).toBe(true);
    expect(partial.channels.has(3)).toBe(false);

    for (const rawCol of [1, 2]) {
      const pArr = partial.channels.get(rawCol)!;
      const fArr = full[rawCol];
      for (let e = 0; e < nEv; e++) {
        const diff = Math.abs(pArr[e] - fArr[e]) / Math.max(1, Math.abs(fArr[e]));
        expect(diff).toBeLessThan(1e-6);
      }
    }
  });

  it('rejects singular and near-singular (cond > 1e8) spillover matrices', () => {
    const singular = [
      [1, 1],
      [1, 1],
    ];
    expect(() => invertMatrixChecked(singular)).toThrow(/singular/i);

    const nearSingular = [
      [1, 1 - 1e-10],
      [1, 1],
    ];
    expect(() => invertMatrixChecked(nearSingular)).toThrow(/near-singular|singular/i);
  });

  it('enforces exact 3-mode slider stepping, keyboard modifiers, and [-10, 100] clamps', () => {
    expect(clampCompPct(12.346)).toBe(12.35);
    expect(clampCompPct(-25)).toBe(-10);
    expect(clampCompPct(150)).toBe(100);

    // Drag thumb snaps to 0.01% on [0, 100]
    expect(snapCompPctFromTrack(0.123456)).toBe(12.35);
    expect(snapCompPctFromTrack(-0.2)).toBe(0);
    expect(snapCompPctFromTrack(1.5)).toBe(100);

    // Track click moves +-1% toward clicked side, never jumps
    expect(stepCompTrackClick(12.35, 80)).toBe(13.35);
    expect(stepCompTrackClick(12.35, 2)).toBe(11.35);
    expect(stepCompTrackClick(0.25, 0)).toBe(-0.75);

    // Fine tuners: 0.01% normal, 0.1% with Shift, reaches negative down to -10%
    expect(stepCompFine(12.35, 1, false)).toBe(12.36);
    expect(stepCompFine(12.35, -1, false)).toBe(12.34);
    expect(stepCompFine(12.35, 1, true)).toBe(12.45);
    expect(stepCompFine(-9.95, -1, true)).toBe(-10);

    // Keyboard steps
    expect(stepCompKey(10, 'ArrowRight')).toBe(10.01);
    expect(stepCompKey(10, 'ArrowLeft', { shiftKey: true })).toBe(9.9);
    expect(stepCompKey(10, 'ArrowUp', { ctrlKey: true })).toBe(11);
    expect(stepCompKey(45, 'Home')).toBe(0);
    expect(stepCompKey(45, 'End')).toBe(100);
    expect(stepCompKey(45, 'KeyA')).toBeNull();
  });

  it('coalesces continuous slider gesture into a single undo entry and supports Esc revert', () => {
    const ws = emptyWorkspace();
    ws.compensations.push({
      id: 'c1',
      name: 'Matrix',
      source: 'manual',
      channels: ['FITC', 'PE'],
      matrix: [
        [1, 0.1],
        [0.05, 1],
      ],
      initialMatrix: [
        [1, 0.1],
        [0.05, 1],
      ],
    });
    useStore.getState().replaceWorkspace(ws);
    expect(useStore.getState().past.length).toBe(0);

    const key = 'comp-slider:c1:0:1';
    for (const v of [0.12, 0.15, 0.19, 0.24]) {
      useStore.getState().update((w) => {
        w.compensations[0].matrix[0][1] = v;
      }, key);
    }
    expect(useStore.getState().past.length).toBe(1);
    expect(useStore.getState().ws.compensations[0].matrix[0][1]).toBeCloseTo(0.24, 9);

    // Undo restores the initial value in one step
    useStore.getState().undo();
    expect(useStore.getState().ws.compensations[0].matrix[0][1]).toBeCloseTo(0.1, 9);
    expect(useStore.getState().past.length).toBe(0);

    // Redo restores 0.24
    useStore.getState().redo();
    expect(useStore.getState().ws.compensations[0].matrix[0][1]).toBeCloseTo(0.24, 9);

    // cancelGroup simulates Esc revert during an active gesture
    useStore.getState().breakGroup();
    const key2 = 'comp-slider:c1:1:0';
    useStore.getState().update((w) => {
      w.compensations[0].matrix[1][0] = 0.22;
    }, key2);
    useStore.getState().cancelGroup(key2);
    expect(useStore.getState().ws.compensations[0].matrix[1][0]).toBeCloseTo(0.05, 9);
  });
});

// ============================================================================
// 2. DRAG-TO-RESCALE AXES
// ============================================================================

describe('Drag-to-rescale axis math', () => {
  const linLimits = { min: 0, max: 262144 };

  it('pan preserves axis span L exactly inside channel limits', () => {
    const init = axisDragStateFrom({ type: 'linear', min: 20000, max: 120000 });
    const panned = panAxis(init, 50, 200, linLimits);
    const b = panned.base as Extract<BaseScaleDef, { type: 'linear' }>;
    expect(b.max - b.min).toBeCloseTo(100000, 9);
    // Positive dp (+50px out of 200px) shifts window downward by 25% of span = -25000
    expect(b.min).toBeCloseTo(-5000, 9);
    expect(b.max).toBeCloseTo(95000, 9);
  });

  it('zoom keeps cursor anchor u0 invariant within 1e-9', () => {
    const init = axisDragStateFrom({ type: 'linear', min: 10000, max: 210000 });
    const frac = 0.37;
    const L0 = 200000;
    const u0 = 10000 + frac * L0;

    const zoomedIn = zoomAxis(init, frac, -240, linLimits);
    const b = zoomedIn.base as Extract<BaseScaleDef, { type: 'linear' }>;
    const u0After = b.min + frac * (b.max - b.min);
    expect(Math.abs(u0After - u0)).toBeLessThan(1e-9);
    expect(b.max - b.min).toBeLessThan(L0);

    // Same anchor invariance for logicle display window
    const logicleInit = axisDragStateFrom({ type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 }, [0.1, 0.9]);
    const lu0 = 0.1 + frac * 0.8;
    const lZoom = zoomAxis(logicleInit, frac, -200, linLimits);
    expect(lZoom.win).toBeDefined();
    const lu0After = lZoom.win![0] + frac * (lZoom.win![1] - lZoom.win![0]);
    expect(Math.abs(lu0After - lu0)).toBeLessThan(1e-9);
  });

  it('clamps min span and +/-20% channel limits on zoom and edge handles', () => {
    const init = axisDragStateFrom({ type: 'linear', min: 0, max: 262144 });
    // Extreme zoom in hits 1e-6 * dataSpan floor
    let cur = init;
    for (let i = 0; i < 40; i++) cur = zoomAxis(cur, 0.5, -1000, linLimits);
    const bIn = cur.base as Extract<BaseScaleDef, { type: 'linear' }>;
    expect(bIn.max - bIn.min).toBeGreaterThanOrEqual(262144 * 1e-6 - 1e-9);

    // Extreme zoom out clamps to [-20%, +120%] of channel range
    let out = init;
    for (let i = 0; i < 10; i++) out = zoomAxis(out, 0.5, 1000, linLimits);
    const bOut = out.base as Extract<BaseScaleDef, { type: 'linear' }>;
    expect(bOut.min).toBeGreaterThanOrEqual(-0.2 * 262144 - 1e-6);
    expect(bOut.max).toBeLessThanOrEqual(1.2 * 262144 + 1e-6);

    // Edge handle only moves the chosen end
    const edgeMin = dragAxisEdge(init, 'min', 40, 200, linLimits);
    const bm = edgeMin.base as Extract<BaseScaleDef, { type: 'linear' }>;
    expect(bm.max).toBeCloseTo(262144, 9);
    expect(bm.min).toBeGreaterThan(0);

    const edgeMax = dragAxisEdge(init, 'max', -40, 200, linLimits);
    const bx = edgeMax.base as Extract<BaseScaleDef, { type: 'linear' }>;
    expect(bx.min).toBeCloseTo(0, 9);
    expect(bx.max).toBeLessThan(262144);
  });

  it('operates in log10 space for log axes and enforces >= 0.1 decade min span', () => {
    const logInit = axisDragStateFrom({ type: 'log', min: 10, max: 1e5 }); // [1, 5], span 4 decades
    const panned = panAxis(logInit, 25, 100, { min: 1, max: 1e6 });
    const pb = panned.base as Extract<BaseScaleDef, { type: 'log' }>;
    // 25% of 4 decades = 1 decade shift down -> [10^0, 10^4]
    expect(Math.log10(pb.max) - Math.log10(pb.min)).toBeCloseTo(4, 9);
    expect(Math.log10(pb.min)).toBeCloseTo(0, 9);
    expect(Math.log10(pb.max)).toBeCloseTo(4, 9);

    // Extreme zoom in respects >= 0.1 decade min span
    let z = logInit;
    for (let i = 0; i < 30; i++) z = zoomAxis(z, 0.5, -1000, { min: 1, max: 1e6 });
    const zb = z.base as Extract<BaseScaleDef, { type: 'log' }>;
    expect(Math.log10(zb.max) - Math.log10(zb.min)).toBeGreaterThanOrEqual(0.1 - 1e-9);
  });

  it('clamps logicle W within valid Parks-Roederer-Moore domain and preserves T, M, A', () => {
    const def: Extract<BaseScaleDef, { type: 'logicle' }> = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
    const wider = dragLogicleW(def, 10000);
    expect(wider.T).toBe(def.T);
    expect(wider.M).toBe(def.M);
    expect(wider.A).toBe(def.A);
    expect(wider.W).toBeLessThanOrEqual(2.0);
    expect(2 * wider.W).toBeLessThan(wider.M);
    expect(() => makeScale(wider)).not.toThrow();

    const narrower = dragLogicleW(def, -10000);
    expect(narrower.W).toBeGreaterThanOrEqual(0);
    expect(() => makeScale(narrower)).not.toThrow();

    expect(isInLogicleZeroRegion(def, makeScale(def).fwd(0))).toBe(true);
  });

  it('synchronizes dragged visible raw bounds cleanly with makeScale().inv', () => {
    const base: Extract<BaseScaleDef, { type: 'logicle' }> = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
    const state = axisDragStateFrom(base, [0.2, 0.85]);
    const vis = axisVisibleRawBounds(state);
    const sc = makeScale(base);
    expect(vis.minRaw).toBeCloseTo(sc.inv(0.2), 6);
    expect(vis.maxRaw).toBeCloseTo(sc.inv(0.85), 6);
  });
});

// ============================================================================
// 3. PROLIFERATION GENERATION GATES & PLOT RENDERING
// ============================================================================

describe('Proliferation generation gates, control guide & plot', () => {
  it('equal-weighted-density bisection equals midpoint for equal widths & areas, shifts toward smaller component otherwise', () => {
    const mu0 = 4.0;
    const mu1 = 4.0 - LOG10_2;
    const mid = 0.5 * (mu0 + mu1);

    const tEq = solveGenerationBoundary(mu0, 0.07, 1000, mu1, 0.07, 1000);
    expect(tEq).toBeCloseTo(mid, 10);

    // G0 has much smaller area than G1 -> equal-density point moves toward mu0 (higher x)
    const tSmallHi = solveGenerationBoundary(mu0, 0.07, 200, mu1, 0.07, 2000);
    expect(tSmallHi).toBeGreaterThan(mid);
    expect(tSmallHi).toBeLessThan(mu0);

    // G1 has much smaller area than G0 -> equal-density point moves toward mu1 (lower x)
    const tSmallLo = solveGenerationBoundary(mu0, 0.07, 2000, mu1, 0.07, 200);
    expect(tSmallLo).toBeLessThan(mid);
    expect(tSmallLo).toBeGreaterThan(mu1);

    // Degenerate zero-area component falls back cleanly to midpoint
    expect(solveGenerationBoundary(mu0, 0.07, 0, mu1, 0.07, 1000)).toBeCloseTo(mid, 10);
  });

  it('produces contiguous, non-overlapping gates covering the full axis and handles drag + Alt-detach', () => {
    const randn = makeNormal(77);
    const trueCounts = [2000, 1500, 1800, 2200, 1600, 900, 400];
    const mu0 = 4.0;
    const sigma = 0.07;
    const events: number[] = [];
    for (let i = 0; i < trueCounts.length; i++) {
      const mu = mu0 - i * LOG10_2;
      for (let k = 0; k < trueCounts[i]; k++) {
        events.push(Math.pow(10, mu + sigma * randn()));
      }
    }
    const fit = fitProliferation(Float32Array.from(events), { generations: 7, widthMode: 'common' });
    expect(fit.ok).toBe(true);

    const bounds = computeGenerationBoundaries(fit);
    expect(bounds.length).toBe(6);
    for (let i = 1; i < bounds.length; i++) {
      expect(bounds[i]).toBeLessThan(bounds[i - 1]);
    }

    const { gates } = computeGenerationGateDefs(fit);
    expect(gates.length).toBe(7);
    // Coverage: G0 top is +Inf, last gen bottom is -Inf, adjacent gates share exact boundary
    expect(gates[0].maxLinear).toBe(Infinity);
    expect(gates[gates.length - 1].minLinear).toBe(-Infinity);
    for (let i = 0; i < gates.length - 1; i++) {
      expect(gates[i].minLinear).toBe(gates[i + 1].maxLinear);
      expect(gates[i].minLinear).toBeGreaterThan(0);
    }

    // Dragging boundary 1 (between G1 and G2) moves both G1.min and G2.max simultaneously
    const target = gates[1].minLog10 - 0.04;
    const moved = moveGenerationBoundary(gates, 1, target);
    expect(moved[1].minLog10).toBeCloseTo(target, 10);
    expect(moved[2].maxLog10).toBeCloseTo(target, 10);
    expect(moved[1].loState).toBe('manual');
    expect(moved[2].hiState).toBe('manual');

    // Enforces minimum 0.05 decade width when dragged past neighbor
    const squeezed = moveGenerationBoundary(gates, 1, gates[1].maxLog10 + 0.5);
    expect(squeezed[1].maxLog10 - squeezed[1].minLog10).toBeGreaterThanOrEqual(MIN_GEN_GATE_WIDTH_DECADE - 1e-9);

    // Alt-detach moves only the selected edge
    const detached = moveGenerationBoundary(gates, 1, target, { detach: true, side: 'hi' });
    expect(detached[1].minLog10).toBeCloseTo(target, 10);
    expect(detached[2].maxLog10).toBeCloseTo(gates[2].maxLog10, 10);
  });

  it('computes advisory control guide mu_c - 2.5*sigma_c and flags < 95% coverage', () => {
    const randn = makeNormal(2025);
    const ctrlVals = new Float32Array(2000);
    for (let i = 0; i < ctrlVals.length; i++) ctrlVals[i] = Math.pow(10, 4.0 + 0.06 * randn());
    const stats = computeControlStats(ctrlVals)!;
    expect(stats).not.toBeNull();

    const guide = computeControlGuide(stats, ctrlVals, Math.pow(10, stats.mu - 2.5 * stats.sigma));
    expect(guide.guideLog10).toBeCloseTo(stats.mu - 2.5 * stats.sigma, 10);
    expect(guide.pctControlInG0).toBeGreaterThan(98);
    expect(guide.lowCoverageWarning).toBe(false);

    // Tight G0 boundary right at control mean cuts off ~50% -> triggers < 95% warning
    const warnGuide = computeControlGuide(stats, ctrlVals, Math.pow(10, stats.mu));
    expect(warnGuide.pctControlInG0).toBeLessThan(60);
    expect(warnGuide.lowCoverageWarning).toBe(true);
  });

  it('synthetic 7-generation dataset recovers DI within 0.25 from hard gates and satisfies exact Roederer identities', () => {
    const randn = makeNormal(9001);
    const trueCounts = [2000, 1500, 1800, 2200, 1600, 900, 400];
    const mu0 = 4.0;
    const sigma = 0.07;
    const rawArr: number[] = [];
    for (let i = 0; i < trueCounts.length; i++) {
      const mu = mu0 - i * LOG10_2;
      for (let k = 0; k < trueCounts[i]; k++) {
        rawArr.push(Math.pow(10, mu + sigma * randn()));
      }
    }
    const vals = Float32Array.from(rawArr);
    const truth = computeProliferationIndices(trueCounts, [], []);

    const fit = fitProliferation(vals, { generations: 7, widthMode: 'common' });
    expect(fit.ok).toBe(true);

    const { gates } = computeGenerationGateDefs(fit);
    const gateCounts = gates.map((g) => {
      let c = 0;
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i];
        if (v >= g.minLinear && v < g.maxLinear) c++;
      }
      return c;
    });

    const totalGated = gateCounts.reduce((a, b) => a + b, 0);
    expect(totalGated).toBe(vals.length);

    const fromGates = computeIndicesFromGateCounts(gateCounts, fit.params.areas);
    expect(Math.abs(fromGates.indices.divisionIndex - truth.divisionIndex)).toBeLessThanOrEqual(0.25);

    // Exact Roederer identity: DI === PI * (%Divided / 100) for both model areas and gate counts
    const checkIdentity = (ind: ReturnType<typeof computeProliferationIndices>) => {
      expect(ind.divisionIndex).toBeCloseTo((ind.proliferationIndex * ind.percentDivided) / 100, 10);
    };
    checkIdentity(truth);
    checkIdentity(fit.indices);
    checkIdentity(fromGates.indices);

    // Zero-denominator guard (all events in G0 -> PI and RI are NaN)
    const unstim = computeIndicesFromGateCounts([5000, 0, 0, 0]);
    expect(unstim.indices.divisionIndex).toBe(0);
    expect(unstim.indices.percentDivided).toBe(0);
    expect(Number.isNaN(unstim.indices.proliferationIndex)).toBe(true);
    expect(Number.isNaN(unstim.indices.replicationIndex)).toBe(true);
    expect(unstim.warnings.length).toBeGreaterThan(0);

    // All-zero counts guard
    const empty = computeIndicesFromGateCounts([0, 0, 0]);
    expect(Number.isNaN(empty.indices.divisionIndex)).toBe(true);
    expect(empty.warnings.length).toBeGreaterThan(0);
  });

  it('renders plotType "prolif" (with and without residual strip) cleanly via SvgPainter', () => {
    const randn = makeNormal(31415);
    const nEv = 1500;
    const cfse = new Float32Array(nEv);
    const counts = [400, 400, 400, 300];
    let pos = 0;
    for (let g = 0; g < counts.length; g++) {
      const mu = 4.2 - g * LOG10_2;
      for (let k = 0; k < counts[g]; k++) cfse[pos++] = Math.pow(10, mu + 0.06 * randn());
    }
    const eng = new Engine();
    const ws = emptyWorkspace();
    ws.samples.push({
      id: 's1',
      name: 'CFSE_sample.fcs',
      fileName: 'CFSE_sample.fcs',
      fileSize: nEv * 4,
      eventCount: nEv,
      channels: [{ name: 'CFSE-A', label: 'CFSE', range: 262144 }],
      compId: null,
    });
    ws.scales['CFSE-A'] = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
    ws.proliferation = {
      population: 'root',
      channel: 'CFSE-A',
      generations: 4,
      autoG: false,
      widthMode: 'common',
      bins: 128,
      lockGen0: false,
      bgMode: 'none',
      indicesSource: 'model',
    };
    eng.addSample('s1', {
      version: 'FCS3.1',
      eventCount: nEv,
      channels: [
        {
          index: 0,
          name: 'CFSE-A',
          label: 'CFSE',
          range: 262144,
          bits: 32,
          logDecades: 0,
          logOffset: 0,
          gain: 1,
          displayHint: 'log',
        },
      ],
      data: [cfse],
      keywords: {},
      warnings: [],
    });

    const item = newPlotItem('prolif', 'CFSE-A', 'CFSE-A', 0, 0, 260, 220, 'root');
    item.options.prolifShowResiduals = false;

    // Default worksheet proliferation plot: clean histogram without model curves or metrics box
    const svgClean = new SvgPainter('pr0');
    renderPlot(svgClean, item, 260, 220, {
      ws,
      engine: eng,
      activeSampleId: 's1',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG proliferation plot should not require raster canvas');
      },
    });
    const outClean = svgClean.toString();
    expect(outClean).toContain('CFSE');
    expect(outClean).not.toContain('DI ');

    // Opt-in model curves + metrics box enabled
    item.options.prolifShowModel = true;
    item.options.prolifShowMetrics = true;
    const svg1 = new SvgPainter('pr1');
    renderPlot(svg1, item, 260, 220, {
      ws,
      engine: eng,
      activeSampleId: 's1',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG proliferation plot should not require raster canvas');
      },
    });
    const out1 = svg1.toString();
    expect(out1).toContain('G0');
    expect(out1).toContain('DI');

    // With optional residual strip enabled
    item.options.prolifShowResiduals = true;
    const svg2 = new SvgPainter('pr2');
    renderPlot(svg2, item, 260, 240, {
      ws,
      engine: eng,
      activeSampleId: 's1',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG proliferation plot with residuals should not require raster canvas');
      },
    });
    const out2 = svg2.toString();
    expect(out2).toContain('res');

    // Control sample exclusion: generation gates apply to experimental tubes only, not to undivided/unstained controls
    const randCtrl = makeNormal(42);
    const ctrlVals = new Float32Array(500);
    for (let k = 0; k < ctrlVals.length; k++) ctrlVals[k] = Math.pow(10, 4.5 + 0.06 * randCtrl());
    ws.samples.push({
      id: 'ctrl',
      name: 'unstim_ctrl.fcs',
      fileName: 'unstim_ctrl.fcs',
      fileSize: ctrlVals.length * 4,
      eventCount: ctrlVals.length,
      channels: [{ name: 'CFSE-A', label: 'CFSE', range: 262144 }],
      compId: null,
    });
    eng.addSample('ctrl', {
      version: 'FCS3.1',
      eventCount: ctrlVals.length,
      channels: [
        {
          index: 0,
          name: 'CFSE-A',
          label: 'CFSE',
          range: 262144,
          bits: 32,
          logDecades: 0,
          logOffset: 0,
          gain: 1,
          displayHint: 'log',
        },
      ],
      data: [ctrlVals],
      keywords: {},
      warnings: [],
    });
    ws.proliferation!.controlSampleId = 'ctrl';
    ws.populations.push(
      {
        id: 'pop_g0',
        name: 'G0',
        parentId: null,
        gate: { type: 'range', x: 'CFSE-A', min: 10 ** 4.2, max: Infinity },
        color: '#2563eb',
        prolifGen: { groupId: 'pg1', generation: 0, totalGenerations: 2, loState: 'model', hiState: 'model' },
      },
      {
        id: 'pop_g1',
        name: 'G1',
        parentId: null,
        gate: { type: 'range', x: 'CFSE-A', min: -Infinity, max: 10 ** 4.2 },
        color: '#16a34a',
        prolifGen: { groupId: 'pg1', generation: 1, totalGenerations: 2, loState: 'model', hiState: 'model' },
      },
    );

    expect(applies(ws, 's1', 'pop_g0')).toBe(true);
    expect(applies(ws, 's1', 'pop_g1')).toBe(true);
    // Undivided control: keep G0 so user can set the reference gate, hide divided generations G1..Gn
    expect(applies(ws, 'ctrl', 'pop_g0')).toBe(true);
    expect(applies(ws, 'ctrl', 'pop_g1')).toBe(false);

    // Control plot renders clean histogram with G0 visible and G1 hidden
    item.options.prolifShowModel = false;
    item.options.prolifShowMetrics = false;
    item.options.prolifShowResiduals = false;
    const svgCtrl = new SvgPainter('pr_ctrl');
    renderPlot(svgCtrl, item, 260, 220, {
      ws,
      engine: eng,
      activeSampleId: 'ctrl',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG control proliferation plot should not require raster canvas');
      },
    });
    const outCtrl = svgCtrl.toString();
    expect(outCtrl).toContain('G0');
    expect(outCtrl).not.toContain('>G1<');

    // Unstained / background control hides all generation gates (including G0)
    ws.proliferation!.bgSampleId = 'bg_ctrl';
    expect(applies(ws, 'bg_ctrl', 'pop_g0')).toBe(false);
    expect(applies(ws, 'bg_ctrl', 'pop_g1')).toBe(false);

    // Cascading from G0 on undivided control redesigns G1..Gn in exact 2-fold (log10(2)) contiguous steps
    const sampleSpecs = [0, 1, 2, 3].map((i) => ({
      generation: i,
      name: `G${i}`,
      minLinear: i === 3 ? -Infinity : Math.pow(10, 4.0 - i * LOG10_2),
      maxLinear: i === 0 ? Infinity : Math.pow(10, 4.0 - (i - 1) * LOG10_2),
      minLog10: i === 3 ? -Infinity : 4.0 - i * LOG10_2,
      maxLog10: i === 0 ? Infinity : 4.0 - (i - 1) * LOG10_2,
      color: '#2563eb',
      loState: 'model' as const,
      hiState: 'model' as const,
      modelLoLinear: i === 3 ? -Infinity : Math.pow(10, 4.0 - i * LOG10_2),
      modelHiLinear: i === 0 ? Infinity : Math.pow(10, 4.0 - (i - 1) * LOG10_2),
    }));
    const cascaded = cascadeGenerationGatesFromG0(sampleSpecs, 4.35);
    expect(cascaded[0].minLog10).toBeCloseTo(4.35, 6);
    expect(cascaded[0].maxLog10).toBe(Infinity);
    for (let i = 1; i < cascaded.length; i++) {
      expect(cascaded[i].maxLog10).toBeCloseTo(cascaded[i - 1].minLog10, 6);
      if (i < cascaded.length - 1) {
        expect(cascaded[i].maxLog10 - cascaded[i].minLog10).toBeCloseTo(LOG10_2, 6);
      }
    }
    expect(cascaded[3].minLog10).toBe(-Infinity);

    // Experimental tube still reports control coverage in G0
    const summary = eng.prolifGateSummary(ws, 's1', null, 'CFSE-A');
    expect(summary.controlGuide).not.toBeNull();
    expect(summary.controlGuide!.pctControlInG0).toBeGreaterThan(95);
  });

  it('fits single-peak control model and builds contiguous 2-fold generation gates from control G0', () => {
    const randn = makeNormal(4242);
    const n = 2000;
    const ctrlVals = new Float32Array(n);
    for (let i = 0; i < n; i++) ctrlVals[i] = Math.pow(10, 4.5 + randn() * 0.08);

    const model = fitControlPeakModel(ctrlVals, 128);
    expect(model).not.toBeNull();
    expect(model!.stats.mu).toBeCloseTo(4.5, 1);
    expect(model!.stats.sigma).toBeCloseTo(0.08, 1);
    expect(model!.defaultG0Log10).toBeCloseTo(model!.stats.mu - 2.5 * model!.stats.sigma, 6);
    expect(model!.histogram.nModeled).toBe(n);

    const specs = buildGenerationGatesFromControlG0(model!.defaultG0Log10, 6);
    expect(specs).toHaveLength(6);
    expect(specs[0].name).toBe('G0');
    expect(specs[0].maxLinear).toBe(Infinity);
    expect(specs[0].minLog10).toBeCloseTo(model!.defaultG0Log10, 6);
    for (let i = 1; i < specs.length; i++) {
      expect(specs[i].maxLog10).toBeCloseTo(specs[i - 1].minLog10, 6);
      if (i < specs.length - 1) {
        expect(specs[i].maxLog10 - specs[i].minLog10).toBeCloseTo(LOG10_2, 6);
      }
    }
    expect(specs[5].minLinear).toBe(-Infinity);
  });

  it('places ONLY G0 on per-sample scoped control parent (Kaluza-style), G0..Gn on stimulated parents, and cascades drags live', () => {
    const randn = makeNormal(9001);
    const makeSampleData = (mu: number, sigma: number, n: number) => {
      const vals = new Float32Array(n);
      for (let i = 0; i < n; i++) vals[i] = Math.pow(10, mu + randn() * sigma);
      return vals;
    };
    const ctrlData = makeSampleData(4.4, 0.07, 800);
    const stimData = new Float32Array(1200);
    for (let i = 0; i < 400; i++) stimData[i] = Math.pow(10, 4.4 + randn() * 0.07);
    for (let i = 400; i < 800; i++) stimData[i] = Math.pow(10, 4.4 - LOG10_2 + randn() * 0.07);
    for (let i = 800; i < 1200; i++) stimData[i] = Math.pow(10, 4.4 - 2 * LOG10_2 + randn() * 0.07);

    const chMeta = [
      { index: 0, name: 'FL9-A', label: 'CellTrace Violet', range: 1e6, bits: 20, gain: 1, logDecades: 0, logOffset: 0, displayHint: 'log' as const },
    ];
    engine.addSample('k_ctrl', { version: 'FCS3.1', eventCount: ctrlData.length, channels: chMeta, data: [ctrlData], keywords: {}, warnings: [] });
    engine.addSample('k_stim', { version: 'FCS3.1', eventCount: stimData.length, channels: chMeta, data: [stimData], keywords: {}, warnings: [] });

    const ws = emptyWorkspace();
    ws.samples = [
      { id: 'k_ctrl', name: 'CONTROL unstim', fileName: 'unstim.fcs', fileSize: ctrlData.byteLength, eventCount: ctrlData.length, channels: chMeta, compId: null },
      { id: 'k_stim', name: 'CONTROL pha', fileName: 'pha.fcs', fileSize: stimData.byteLength, eventCount: stimData.length, channels: chMeta, compId: null },
    ];
    // Per-sample scoped parent populations (mirrors Kaluza BC vs BE)
    ws.populations = [
      {
        id: 'pop_bc',
        name: 'BC',
        parentId: null,
        scope: { samples: ['k_ctrl'] },
        gate: { type: 'range', x: 'FL9-A', min: 1, max: 1e6 },
        color: '#2563eb',
      },
      {
        id: 'pop_be',
        name: 'BE',
        parentId: null,
        scope: { samples: ['k_stim'] },
        gate: { type: 'range', x: 'FL9-A', min: 1, max: 1e6 },
        color: '#16a34a',
      },
    ];
    ws.proliferation = {
      population: 'pop_be',
      channel: 'FL9-A',
      generations: 6,
      autoG: false,
      widthMode: 'common',
      bins: 128,
      lockGen0: true,
      controlSampleId: 'k_ctrl',
      controlPopId: 'pop_bc',
      bgMode: 'none',
    };
    useStore.setState({ ws });

    // 1. Control-first sync puts ONLY G0 under pop_bc and G0..G5 under pop_be
    const ok = syncControlG0AndGenerations({
      controlSampleId: 'k_ctrl',
      controlPopId: 'pop_bc',
      stimPopIds: ['pop_be'],
      channel: 'FL9-A',
      g0MinLinear: Math.pow(10, 4.2),
      generations: 6,
      state: 'model',
    });
    expect(ok).toBe(true);

    const afterSync = useStore.getState().ws;
    const ctrlGates = findProlifGenGates(afterSync, 'pop_bc', 'FL9-A');
    const stimGates = findProlifGenGates(afterSync, 'pop_be', 'FL9-A');
    expect(ctrlGates).toHaveLength(1);
    expect(ctrlGates[0].name).toBe('G0');
    expect(stimGates).toHaveLength(6);
    expect(stimGates.map((g) => g.name)).toEqual(['G0', 'G1', 'G2', 'G3', 'G4', 'G5']);
    expect(applies(afterSync, 'k_ctrl', ctrlGates[0].id)).toBe(true);

    // 2. Dragging the single G0 gate on the control plot cascades G0..G5 on pop_be in 2-fold steps
    const ctrlG0 = findControlG0Gate(afterSync, 'pop_bc', 'FL9-A')!;
    const dragged = dragProlifBoundary('pop_bc', 'FL9-A', 'k_ctrl', ctrlG0.id, 'min', Math.pow(10, 4.05), {
      detach: false,
      historyKey: 'test-ctrl-drag',
    });
    expect(dragged).toBe(true);

    const afterDrag = useStore.getState().ws;
    const ctrlG0After = findControlG0Gate(afterDrag, 'pop_bc', 'FL9-A')!;
    const stimAfter = findProlifGenGates(afterDrag, 'pop_be', 'FL9-A');
    expect(ctrlG0After.gate.type === 'range' ? Math.log10(ctrlG0After.gate.min) : NaN).toBeCloseTo(4.05, 5);
    expect(stimAfter[0].gate.type === 'range' ? Math.log10(stimAfter[0].gate.min) : NaN).toBeCloseTo(4.05, 5);
    expect(stimAfter[1].gate.type === 'range' ? Math.log10(stimAfter[1].gate.max) : NaN).toBeCloseTo(4.05, 5);
    expect(stimAfter[1].gate.type === 'range' ? Math.log10(stimAfter[1].gate.min) : NaN).toBeCloseTo(4.05 - LOG10_2, 5);

    // 3. Control + Stim worksheet plot creation puts Control plot (G0 only) + Stim plot (G0..G5), model overlay OFF by default
    const sheetId = afterDrag.worksheets[0].id;
    const created = addProlifControlAndStimPlots(sheetId, {
      channel: 'FL9-A',
      controlSampleId: 'k_ctrl',
      controlPopId: 'pop_bc',
      stimSampleIds: ['k_stim'],
      stimPopId: 'pop_be',
    });
    expect(created).toHaveLength(2);
    expect(created[0].layers[0].sample).toBe('k_ctrl');
    expect(created[0].layers[0].population).toBe('pop_bc');
    expect(created[0].options.prolifShowModel).toBe(false);
    expect(created[1].layers[0].sample).toBe('k_stim');
    expect(created[1].layers[0].population).toBe('pop_be');
    expect(created[1].options.prolifShowModel).toBe(false);

    // Verify rendered SVG for control plot visibly shows G0 and NOT G1..G5, and model-on control renders only 1 peak (G0)
    const wsFinal = useStore.getState().ws;
    const svgCtrl = new SvgPainter('k_ctrl_svg');
    renderPlot(svgCtrl, created[0], 260, 220, {
      ws: wsFinal,
      engine,
      activeSampleId: 'k_ctrl',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG control plot should not require raster canvas');
      },
    });
    expect(svgCtrl.toString()).toContain('G0');
    expect(svgCtrl.toString()).not.toContain('>G1<');

    // Stimulated plot renders G0 and G1..G5
    const svgStim = new SvgPainter('k_stim_svg');
    renderPlot(svgStim, created[1], 260, 220, {
      ws: wsFinal,
      engine,
      activeSampleId: 'k_stim',
      selectedPopId: null,
      rasterScale: 1,
      makeCanvas: () => {
        throw new Error('SVG stim plot should not require raster canvas');
      },
    });
    expect(svgStim.toString()).toContain('G0');
    expect(svgStim.toString()).toContain('G1');
  });
});

describe('Clear all gates workspace reset', () => {
  const buildSeededWorkspace = () => {
    const ws = emptyWorkspace();
    ws.samples = [
      { id: 's1', name: 'Control', fileName: 'ctrl.fcs', fileSize: 1000, eventCount: 500, channels: [], compId: 'c1' },
      { id: 's2', name: 'Stim', fileName: 'stim.fcs', fileSize: 1000, eventCount: 500, channels: [], compId: 'c1' },
    ];
    ws.groups = [{ id: 'g1', name: 'Cohort A', color: '#2563eb', sampleIds: ['s1', 's2'] }];
    ws.compensations = [{ id: 'c1', name: 'Spillover', channels: ['FL1-A', 'FL2-A'], matrix: [[1, 0.1], [0.05, 1]], source: 'manual' }];
    ws.populations = [
      { id: 'p_live', name: 'Live', parentId: null, gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 10, xmax: 100, ymin: 10, ymax: 100 }, color: '#2563eb' },
      { id: 'p_cd4', name: 'CD4+', parentId: 'p_live', gate: { type: 'range', x: 'FL1-A', min: 100, max: 1e5 }, color: '#16a34a' },
    ];
    const plot = newPlotItem('pseudo', 'FSC-A', 'SSC-A', 10, 10, 200, 200, 'p_live', 's1');
    plot.keepGates = ['p_live'];
    plot.options.labelPos = { p_live: [0.5, 0.5] };
    plot.options.labelOff = { p_cd4: [0.1, 0.1] };
    ws.worksheets[0].items.push(plot);
    ws.tables = [
      {
        id: 't1',
        name: 'Stats',
        sampleSet: 'all',
        columns: [
          { id: 'c_root', population: 'root', stat: 'count' },
          { id: 'c_cd4', population: 'p_cd4', stat: 'freqParent' },
        ],
      },
    ];
    ws.proliferation = {
      population: 'p_live',
      channel: 'FL1-A',
      generations: 6,
      autoG: false,
      widthMode: 'common',
      bins: 128,
      lockGen0: true,
      controlSampleId: 's1',
      controlPopId: 'p_live',
      bgMode: 'none',
    };
    return ws;
  };

  it('removes all gates while preserving samples, groups, compensation, and existing plots (resetting references to root) with full Undo', () => {
    const ws = buildSeededWorkspace();
    useStore.getState().replaceWorkspace(ws, { keepHistory: false });
    useStore.getState().setUI({ selectedPopId: 'p_cd4', importedGatesOffer: true });

    const res = clearAllGates({ resetSheets: false, quiet: true });
    expect(res).toEqual({ removedGates: 2, resetSheets: false });

    const after = useStore.getState().ws;
    expect(after.populations).toHaveLength(0);
    expect(after.samples).toHaveLength(2);
    expect(after.groups).toHaveLength(1);
    expect(after.compensations).toHaveLength(1);
    // Existing worksheet plot kept, but reset to root with stale gate refs stripped
    expect(after.worksheets[0].items).toHaveLength(1);
    const p = after.worksheets[0].items[0];
    expect(p.kind).toBe('plot');
    if (p.kind === 'plot') {
      expect(p.layers[0].population).toBe('root');
      expect(p.keepGates).toBeUndefined();
      expect(p.options.labelPos).toEqual({});
      expect(p.options.labelOff).toEqual({});
    }
    // Root table column kept, gated column removed
    expect(after.tables[0].columns.map((c) => c.id)).toEqual(['c_root']);
    expect(after.proliferation?.population).toBe('root');
    expect(after.proliferation?.controlPopId).toBe('root');
    expect(useStore.getState().ui.selectedPopId).toBeNull();
    expect(useStore.getState().ui.importedGatesOffer).toBe(false);

    // Undo brings all gates and references back
    useStore.getState().undo();
    expect(useStore.getState().ws.populations).toHaveLength(2);
    expect(useStore.getState().ws.tables[0].columns).toHaveLength(2);
  });

  it('optionally resets worksheets and tables to a fresh blank sheet while keeping samples, groups, and compensation', () => {
    const ws = buildSeededWorkspace();
    useStore.getState().replaceWorkspace(ws, { keepHistory: false });

    const res = clearAllGates({ resetSheets: true, quiet: true });
    expect(res).toEqual({ removedGates: 2, resetSheets: true });

    const after = useStore.getState().ws;
    expect(after.populations).toHaveLength(0);
    expect(after.worksheets).toHaveLength(1);
    expect(after.worksheets[0].items).toHaveLength(0);
    expect(after.tables).toHaveLength(0);
    expect(after.samples).toHaveLength(2);
    expect(after.groups).toHaveLength(1);
    expect(after.compensations).toHaveLength(1);
    expect(useStore.getState().ui.activeSheetId).toBe(after.worksheets[0].id);

    useStore.getState().undo();
    expect(useStore.getState().ws.populations).toHaveLength(2);
    expect(useStore.getState().ws.worksheets[0].items).toHaveLength(1);
    expect(useStore.getState().ws.tables).toHaveLength(1);
  });
});

