// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Proliferation (dye dilution model) figure panel renderer.
// Uses FlowState's backend-independent Painter so screen canvas, SVG, PDF, PNG, and TIFF
// exports render identically (histogram, filled generation peaks, total fit, mu_i lines,
// and aligned standardized Pearson residuals strip).

import { uid, type ChartItem, type SheetItem } from '../core/model';
import { computeTicks, type ScaleDef } from '../core/transforms';
import type { ProlifFitResult } from '../proliferation/types';
import { itemTheme } from './chart';
import { brightOn, pageColorOf, sheetOf } from './figstyle';
import { measureRich, type Painter, type RichText, type TextStyle } from './painter';
import { fitText, panelLetterBox, placeTitle, PT, type RenderEnv } from './plot';

/** Distinct, colorblind-aware palette for up to 12 generations G0..G11. */
export const GEN_PALETTE = [
  '#2563eb', // G0 cobalt
  '#0891b2', // G1 cyan
  '#0d9488', // G2 teal
  '#16a34a', // G3 green
  '#65a30d', // G4 lime
  '#ca8a04', // G5 ochre
  '#ea580c', // G6 orange
  '#dc2626', // G7 crimson
  '#db2777', // G8 magenta
  '#9333ea', // G9 violet
  '#4f46e5', // G10 indigo
  '#475569', // G11 slate
];

export interface ProlifPanel {
  kind: 'proliferation';
  title: string;
  xTitle: string;
  /** Bin edges e_0..e_B in log10 fluorescence units (length B+1). */
  edges: number[];
  /** Observed counts c_b per bin (length B). */
  counts: number[];
  /** Total expected counts m_b per bin (length B). */
  expected: number[];
  /** Per-generation expected bin counts (length G, each length B). */
  generationCurves: number[][];
  /** Standardized Pearson residuals per bin (length B). */
  residuals: number[];
  /** Peak centres mu_i in log10 units (length G). */
  mu: number[];
  /** Optional background floor x_bg in log10 units. */
  backgroundFloor?: number | null;
  /** Compact summary lines drawn inside the panel (DI, %Divided, PI, R^2, chi2_red). */
  notes?: string[];
  /** True when any Section 4 reliability warning triggered. */
  unreliable?: boolean;
  /** Provenance text shown in the Inspector. */
  source?: string;
}

export type ProlifChartItem = ChartItem & { prolif: ProlifPanel };

export function isProlifPanel(it: SheetItem): it is ProlifChartItem {
  if (it.kind !== 'chart') return false;
  const p = (it as { prolif?: unknown }).prolif as ProlifPanel | undefined;
  return !!p && typeof p === 'object' && p.kind === 'proliferation' && Array.isArray(p.edges) && Array.isArray(p.counts);
}

/** Freeze a ProlifFitResult into a serializable ProlifPanel for screen preview and figure export. */
export function buildProlifPanel(
  fit: ProlifFitResult,
  meta: { title: string; xTitle: string; backgroundFloor?: number | null; source?: string },
): ProlifPanel {
  const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
  const notes = [
    `DI: ${fmt(fit.indices.divisionIndex, 2)} · %Div: ${fmt(fit.indices.percentDivided, 1)}%`,
    `PI: ${fmt(fit.indices.proliferationIndex, 2)} · EI: ${fmt(fit.indices.expansionIndex, 2)}`,
    `R²: ${fmt(fit.r2, 3)} · χ²red: ${fmt(fit.chi2Red, 2)}`,
  ];
  if (fit.unreliable) notes.push('⚠ Fit flagged unreliable');
  return {
    kind: 'proliferation',
    title: meta.title,
    xTitle: meta.xTitle,
    edges: Array.from(fit.histogram.edges),
    counts: Array.from(fit.histogram.counts),
    expected: Array.from(fit.expected),
    generationCurves: fit.generationCurves.map((c) => Array.from(c)),
    residuals: Array.from(fit.residuals),
    mu: [...fit.params.mu],
    backgroundFloor: meta.backgroundFloor ?? null,
    notes,
    unreliable: fit.unreliable,
    source: meta.source,
  };
}

/** Wrap a ProlifPanel as a FlowState worksheet ChartItem (w x h px at x, y). */
export function newProlifItem(panel: ProlifPanel, x: number, y: number, w: number, h: number, fontSize: number): ProlifChartItem {
  return {
    id: uid('chart'),
    kind: 'chart',
    x,
    y,
    w,
    h,
    stat: { id: uid('col'), population: 'root', stat: 'count' },
    mode: 'samples',
    sampleSet: 'all',
    samples: [],
    style: 'bar',
    errorBars: 'none',
    showPoints: false,
    color: GEN_PALETTE[0],
    useGroupColors: false,
    fontSize,
    lineWidth: 1,
    prolif: panel,
  };
}

function tickRuns(label: { base: string; exp?: string }): RichText {
  return label.exp !== undefined ? [{ text: label.base }, { text: label.exp, sup: true }] : label.base;
}

/**
 * Render a Proliferation panel via FlowState's Painter (Canvas / SVG / PDF):
 * - Top frame: observed histogram, filled per-generation peaks, total model curve, vertical mu_i lines.
 * - Bottom frame: aligned standardized Pearson residuals strip with 0 and +/-2 reference lines.
 */
export interface ProlifGateOverlaySpec {
  name: string;
  minLog10: number;
  maxLog10: number;
  color: string;
  pctParent?: number;
}

export function renderProlifPanel(p: Painter, it: ProlifChartItem, env: RenderEnv, overlayGates?: ProlifGateOverlaySpec[]) {
  const c = it.prolif;
  const fs = it.fontSize * PT;
  const lw = Math.max(0.35, it.lineWidth) * PT * 0.75;
  const th = itemTheme(it.bg, it.bgColor, pageColorOf(sheetOf(env.ws, it.id)));
  const st: TextStyle = { family: env.ws.style.fontFamily, size: fs, color: th.fg };
  const smallSt: TextStyle = { ...st, size: Math.max(5.5 * PT, fs * 0.82) };
  const mutedColor = th.dark ? '#94a3b8' : '#64748b';
  const genColor = (i: number) => {
    const hex = GEN_PALETTE[i % GEN_PALETTE.length];
    return th.dark ? brightOn(hex, th.bg ?? '#1d2026') : hex;
  };

  if (th.bg) p.rect(0, 0, it.w, it.h, null, { color: th.bg });

  const B = c.counts.length;
  if (B === 0 || c.edges.length < B + 1) {
    p.text(it.w / 2, it.h / 2, 'No proliferation data', { ...st, color: mutedColor, align: 'center', baseline: 'middle' });
    return;
  }

  const minLog = c.edges[0];
  const maxLog = c.edges[B];
  const spanLog = Math.max(1e-6, maxLog - minLog);

  // Determine vertical scales
  let maxCount = 1;
  for (let b = 0; b < B; b++) {
    if (c.counts[b] > maxCount) maxCount = c.counts[b];
    if (c.expected[b] > maxCount) maxCount = c.expected[b];
  }
  const yMaxCount = maxCount * 1.12;

  let maxAbsResid = 3;
  for (let b = 0; b < B; b++) {
    const r = Math.abs(c.residuals[b] ?? 0);
    if (Number.isFinite(r) && r > maxAbsResid) maxAbsResid = r;
  }
  const yMaxResid = Math.min(20, Math.ceil(maxAbsResid * 1.1));

  // Layout margins
  const tl = fs * 0.38;
  const gap = fs * 0.52;
  const topM = c.title ? fs * 1.7 : fs * 0.7;
  const footH = smallSt.size * 1.15;
  const botM = gap + fs * 1.05 + (c.xTitle ? fs * 1.25 : 0) + footH + fs * 0.2;
  const rightM = fs * 0.85;

  const yScaleDef: ScaleDef = { type: 'linear', min: 0, max: yMaxCount };
  const yt = computeTicks(yScaleDef, { target: 4 }).filter((t) => t.u >= -1e-9 && t.u <= 1 + 1e-9);
  let wy = measureRich(`-${yMaxResid}`, smallSt);
  for (const t of yt) {
    if (t.major && t.label) wy = Math.max(wy, measureRich(tickRuns(t.label), st));
  }
  const leftM = gap + wy + fs * 1.45;

  const availW = Math.max(24, it.w - leftM - rightM);
  const availH = Math.max(40, it.h - topM - botM);
  const stripGap = Math.max(5, fs * 0.55);
  const residH = Math.max(18, Math.min(availH * 0.25, availH - 24));
  const mainH = Math.max(20, availH - residH - stripGap);

  const mainFr = { x: leftM, y: topM, w: availW, h: mainH };
  const resFr = { x: leftM, y: topM + mainH + stripGap, w: availW, h: residH };

  const mapX = (logVal: number) => mainFr.x + ((logVal - minLog) / spanLog) * mainFr.w;
  const mapYCount = (cnt: number) => mainFr.y + mainFr.h - (Math.max(0, cnt) / yMaxCount) * mainFr.h;
  const mapYResid = (r: number) => {
    const clamped = Math.max(-yMaxResid, Math.min(yMaxResid, r));
    return resFr.y + resFr.h * 0.5 - (clamped / yMaxResid) * (resFr.h * 0.44);
  };

  const axisStroke = { color: th.fg, width: lw };
  const tickStroke = { color: th.fg, width: lw * 0.85 };

  // ------------------------------------------------------------------ Upper frame: Histogram + Peaks + Fit
  p.save();
  p.clipRect(mainFr.x, mainFr.y, mainFr.w, mainFr.h);

  // Optional background floor vertical line
  if (c.backgroundFloor != null && Number.isFinite(c.backgroundFloor)) {
    const xBg = mapX(c.backgroundFloor);
    if (xBg >= mainFr.x && xBg <= mainFr.x + mainFr.w) {
      p.rect(mainFr.x, mainFr.y, xBg - mainFr.x, mainFr.h, null, { color: mutedColor, opacity: th.dark ? 0.14 : 0.08 });
      p.line(xBg, mainFr.y, xBg, mainFr.y + mainFr.h, { color: mutedColor, width: lw * 0.9, dash: [2 * lw, 2 * lw] });
    }
  }

  // Observed histogram (filled step bars + subtle outline)
  const histPoly: number[] = [mapX(c.edges[0]), mainFr.y + mainFr.h];
  for (let b = 0; b < B; b++) {
    const x0 = mapX(c.edges[b]);
    const x1 = mapX(c.edges[b + 1]);
    const y = mapYCount(c.counts[b]);
    histPoly.push(x0, y, x1, y);
  }
  histPoly.push(mapX(c.edges[B]), mainFr.y + mainFr.h);
  p.path(histPoly, true, { color: mutedColor, width: lw * 0.75, opacity: 0.75 }, { color: mutedColor, opacity: th.dark ? 0.22 : 0.16 });

  // Per-generation filled peaks
  for (let g = 0; g < c.generationCurves.length; g++) {
    const curve = c.generationCurves[g];
    if (!curve || curve.length !== B) continue;
    let peakVal = 0;
    for (let b = 0; b < B; b++) if (curve[b] > peakVal) peakVal = curve[b];
    if (peakVal <= 1e-4) continue;

    const col = genColor(g);
    const poly: number[] = [mapX(c.edges[0]), mainFr.y + mainFr.h];
    for (let b = 0; b < B; b++) {
      const xm = mapX(0.5 * (c.edges[b] + c.edges[b + 1]));
      poly.push(xm, mapYCount(curve[b]));
    }
    poly.push(mapX(c.edges[B]), mainFr.y + mainFr.h);
    p.path(poly, true, { color: col, width: lw * 0.95, opacity: 0.9 }, { color: col, opacity: th.dark ? 0.30 : 0.22 });
  }

  // Vertical dashed markers at fitted peak centres mu_i
  for (let g = 0; g < c.mu.length; g++) {
    const xMu = mapX(c.mu[g]);
    if (xMu < mainFr.x || xMu > mainFr.x + mainFr.w) continue;
    const col = genColor(g);
    p.line(xMu, mainFr.y, xMu, mainFr.y + mainFr.h, { color: col, width: lw * 0.7, dash: [3 * lw, 2.5 * lw], opacity: 0.7 });
    if (mainFr.w > 120) {
      p.text(xMu, mainFr.y + smallSt.size * 0.95, `G${g}`, {
        ...smallSt,
        size: Math.max(5 * PT, fs * 0.72),
        color: col,
        align: 'center',
        baseline: 'alphabetic',
        halo: { color: th.bg ?? (th.dark ? '#111827' : '#ffffff'), width: 1, opacity: 0.85 },
      });
    }
  }

  // Total fitted model curve (solid high-contrast envelope)
  const fitPts: number[] = [];
  for (let b = 0; b < B; b++) {
    fitPts.push(mapX(0.5 * (c.edges[b] + c.edges[b + 1])), mapYCount(c.expected[b]));
  }
  if (fitPts.length >= 4) {
    p.path(fitPts, false, { color: th.fg, width: Math.max(1.25, lw * 1.65) });
  }

  // Optional live generation gate boundaries overlay (used in Proliferation view Step 2)
  if (overlayGates && overlayGates.length > 0) {
    const bracketY = mainFr.y + smallSt.size * 1.45;
    const tickH = 4;
    for (let i = 0; i < overlayGates.length; i++) {
      const g = overlayGates[i];
      const xLo = Number.isFinite(g.minLog10) ? Math.max(mainFr.x, Math.min(mainFr.x + mainFr.w, mapX(g.minLog10))) : mainFr.x;
      const xHi = Number.isFinite(g.maxLog10) ? Math.max(mainFr.x, Math.min(mainFr.x + mainFr.w, mapX(g.maxLog10))) : mainFr.x + mainFr.w;
      const col = th.dark ? brightOn(g.color, th.bg ?? '#1d2026') : g.color;
      // Draw lower boundary vertical divider (G0 lower edge is prominent solid/dashed anchor)
      if (Number.isFinite(g.minLog10)) {
        const xDiv = mapX(g.minLog10);
        if (xDiv > mainFr.x + 1 && xDiv < mainFr.x + mainFr.w - 1) {
          p.line(xDiv, mainFr.y, xDiv, mainFr.y + mainFr.h, {
            color: i === 0 ? col : mutedColor,
            width: i === 0 ? Math.max(1.3, lw * 1.4) : Math.max(0.75, lw * 0.8),
            dash: i === 0 ? [4, 2] : [2, 3],
            opacity: i === 0 ? 0.9 : 0.65,
          });
        }
      }
      // Subtle top gate bracket + %Parent label when gate span is wide enough
      const spanPx = xHi - xLo;
      if (spanPx >= 8) {
        const yBar = bracketY + (i % 2) * (smallSt.size * 1.15);
        p.line(xLo + 1, yBar, xHi - 1, yBar, { color: col, width: Math.max(1.1, lw * 1.2), opacity: 0.9 });
        if (Number.isFinite(g.minLog10)) p.line(xLo + 1, yBar - tickH / 2, xLo + 1, yBar + tickH / 2, { color: col, width: Math.max(1, lw) });
        if (Number.isFinite(g.maxLog10)) p.line(xHi - 1, yBar - tickH / 2, xHi - 1, yBar + tickH / 2, { color: col, width: Math.max(1, lw) });
        if (spanPx >= 26) {
          const lbl = typeof g.pctParent === 'number' && Number.isFinite(g.pctParent) ? `${g.name} ${g.pctParent.toFixed(0)}%` : g.name;
          p.text(0.5 * (xLo + xHi), yBar - 2.5, lbl, {
            ...smallSt,
            size: Math.max(5 * PT, fs * 0.7),
            color: col,
            weight: i === 0 ? 'bold' : 'normal',
            align: 'center',
            baseline: 'alphabetic',
            halo: { color: th.bg ?? (th.dark ? '#111827' : '#ffffff'), width: 1.2, opacity: 0.92 },
          });
        }
      }
    }
  }

  // Summary metric notes in upper-left inside the frame (with halo so curves stay legible)
  if (c.notes?.length && mainFr.w > 100 && mainFr.h > 45) {
    const noteSt: TextStyle = {
      ...smallSt,
      align: 'left',
      baseline: 'top',
      halo: { color: th.bg ?? (th.dark ? '#111827' : '#ffffff'), width: 1.2, opacity: 0.92 },
    };
    const nlh = noteSt.size * 1.28;
    const noteTop = overlayGates && overlayGates.length > 0 ? mainFr.y + smallSt.size * 3.1 : mainFr.y + smallSt.size * 1.35;
    c.notes.forEach((line, idx) => {
      const warnLine = line.startsWith('⚠');
      p.text(
        mainFr.x + 5,
        noteTop + idx * nlh,
        fitText(line, mainFr.w - 10, noteSt),
        warnLine ? { ...noteSt, color: th.dark ? '#fbbf24' : '#b45309', weight: 'bold' } : noteSt,
      );
    });
  }

  p.restore();

  // Upper frame box & Y-axis ticks/title
  p.rect(mainFr.x, mainFr.y, mainFr.w, mainFr.h, axisStroke, null);
  const yUsed: [number, number][] = [];
  for (const t of yt) {
    const y = mainFr.y + (1 - t.u) * mainFr.h;
    p.line(mainFr.x - (t.major ? tl : tl * 0.55), y, mainFr.x, y, tickStroke);
    if (!t.major || !t.label) continue;
    if (yUsed.some(([a, b]) => y - fs * 0.65 < b && y + fs * 0.65 > a)) continue;
    yUsed.push([y - fs * 0.65, y + fs * 0.65]);
    p.text(mainFr.x - gap, y, tickRuns(t.label), { ...st, align: 'right', baseline: 'middle' });
  }
  p.text(mainFr.x - gap - wy - fs * 0.65, mainFr.y + mainFr.h / 2, 'Count', { ...st, align: 'center', baseline: 'middle' }, -Math.PI / 2);

  // ------------------------------------------------------------------ Lower frame: Residuals strip
  p.save();
  p.clipRect(resFr.x, resFr.y, resFr.w, resFr.h);

  const y0 = mapYResid(0);
  // Subtle +/- 2 reference lines
  if (yMaxResid >= 2) {
    const yp2 = mapYResid(2);
    const ym2 = mapYResid(-2);
    p.line(resFr.x, yp2, resFr.x + resFr.w, yp2, { color: mutedColor, width: lw * 0.5, dash: [2 * lw, 2 * lw], opacity: 0.45 });
    p.line(resFr.x, ym2, resFr.x + resFr.w, ym2, { color: mutedColor, width: lw * 0.5, dash: [2 * lw, 2 * lw], opacity: 0.45 });
  }
  // Zero baseline
  p.line(resFr.x, y0, resFr.x + resFr.w, y0, { color: mutedColor, width: lw * 0.75, opacity: 0.8 });

  // Vertical residual stems
  const binPx = resFr.w / B;
  const stemW = Math.max(0.75, Math.min(2.2, binPx * 0.8));
  for (let b = 0; b < B; b++) {
    const r = c.residuals[b];
    if (!Number.isFinite(r) || Math.abs(r) < 1e-6) continue;
    const xm = mapX(0.5 * (c.edges[b] + c.edges[b + 1]));
    const yr = mapYResid(r);
    const extreme = Math.abs(r) > 3;
    p.line(xm, y0, xm, yr, {
      color: extreme ? (th.dark ? '#f59e0b' : '#d97706') : (th.dark ? '#60a5fa' : '#2563eb'),
      width: stemW,
      opacity: extreme ? 0.95 : 0.78,
    });
  }
  p.restore();

  p.rect(resFr.x, resFr.y, resFr.w, resFr.h, axisStroke, null);

  // Residuals Y-axis ticks (+R, 0, -R)
  for (const val of [yMaxResid, 0, -yMaxResid]) {
    const yr = mapYResid(val);
    p.line(resFr.x - tl * 0.75, yr, resFr.x, yr, tickStroke);
    if (resFr.h >= 28 || val === 0) {
      p.text(resFr.x - gap * 0.85, yr, val === 0 ? '0' : val > 0 ? `+${val}` : `${val}`, {
        ...smallSt,
        size: Math.max(5 * PT, fs * 0.74),
        align: 'right',
        baseline: 'middle',
      });
    }
  }
  p.text(resFr.x - gap - wy - fs * 0.65, resFr.y + resFr.h / 2, 'Resid.', { ...smallSt, align: 'center', baseline: 'middle' }, -Math.PI / 2);

  // Shared log10 X-axis ticks (drawn along bottom of residuals strip)
  const xLogDef: ScaleDef = { type: 'log', min: Math.pow(10, minLog), max: Math.pow(10, maxLog) };
  const xt = computeTicks(xLogDef, { target: Math.max(3, Math.round(resFr.w / (fs * 5))) }).filter((t) => t.u >= -1e-9 && t.u <= 1 + 1e-9);
  const xUsed: [number, number][] = [];
  for (const t of xt) {
    const x = resFr.x + t.u * resFr.w;
    p.line(x, resFr.y + resFr.h, x, resFr.y + resFr.h + (t.major ? tl : tl * 0.55), tickStroke);
    if (!t.major || !t.label) continue;
    const runs = tickRuns(t.label);
    const w = measureRich(runs, st);
    const a = x - w / 2 - fs * 0.25;
    const b = x + w / 2 + fs * 0.25;
    if (xUsed.some(([u0, u1]) => a < u1 && b > u0)) continue;
    xUsed.push([a, b]);
    p.text(x, resFr.y + resFr.h + gap, runs, { ...st, align: 'center', baseline: 'top' });
  }

  // X-axis title
  if (c.xTitle) {
    p.text(resFr.x + resFr.w / 2, resFr.y + resFr.h + gap + fs * 1.15, fitText(c.xTitle, resFr.w, st), {
      ...st,
      align: 'center',
      baseline: 'top',
    });
  }

  // Title
  if (c.title) {
    const bst: TextStyle = { ...st, weight: 'bold' };
    const t = placeTitle(c.title, mainFr.x + mainFr.w / 2, mainFr.w + leftM * 0.5, it.w, mainFr.y - fs * 0.55, bst, panelLetterBox(env.ws, it.id));
    p.text(t.x, mainFr.y - fs * 0.55, t.text, { ...bst, size: t.size, align: 'center', baseline: 'alphabetic' });
  }

  // Research-use-only footer note
  p.text(
    resFr.x + resFr.w,
    it.h - smallSt.size * 0.25,
    fitText('Research use only · Verify against raw data / another tool.', resFr.w, smallSt),
    { ...smallSt, size: Math.max(5 * PT, fs * 0.7), color: mutedColor, align: 'right', baseline: 'bottom' },
  );
}
