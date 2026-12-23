// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Proliferation (dye dilution model) workspace view.
// 2-step control-first workflow:
//   Step 1: Unstimulated control peak model + interactive draggable G0 gate.
//   Step 2: Stimulated tube dye-dilution model + cascaded G0..Gn generation gates,
//           Roederer (2011) indices, aligned residuals, bootstrap CIs, worksheet plots,
//           Statistics table integration, and CSV/Excel export.

import { useEffect, useMemo, useRef, useState } from 'react';
import { engine } from '../core/engine';
import {
  allChannels,
  channelDisplayName,
  isProlifControlSample,
  MM,
  popPath,
  uid,
  type ProlifWorkspaceConfig,
  type StatColumn,
  type Workspace,
} from '../core/model';
import { applies } from '../core/scope';
import { computeTicks, isScatterOrTime, type ScaleDef } from '../core/transforms';
import { csvCell, safeName, saveFile } from '../io/files';
import { writeXlsxBook } from '../io/xlsx';
import {
  computeControlGuide,
  fitControlPeakModel,
  GEN_GATE_PALETTE,
  type ControlPeakModel,
} from '../proliferation/gates';
import { computeControlStats } from '../proliferation/model';
import type { ProlifBootstrapCI, ProlifFitResult, WidthMode } from '../proliferation/types';
import { bodyPt } from '../render/figstyle';
import { CanvasPainter, fitCanvasScale } from '../render/painter';
import {
  buildProlifPanel,
  GEN_PALETTE,
  newProlifItem,
  renderProlifPanel,
  type ProlifGateOverlaySpec,
} from '../render/prolifPanel';
import { useStore } from '../state/store';
import { runProlifBootstrapJob } from '../workers/prolifJobs';
import { ChannelPicker } from './ChannelPicker';
import { Icon } from './icons';
import { addItems, findFreeSlot } from './layoutOps';
import {
  addProlifControlAndStimPlots,
  applyControlG0ToAllSamples,
  findControlG0Gate,
  findProlifGenGates,
  inferParentPopForSample,
  snapG0ToControlGuide,
  syncControlG0AndGenerations,
  syncProlifGenerationGates,
  toggleLockProlifGates,
} from './prolifGateOps';
import { Check, Field, Num, Seg, Sel } from './widgets';
import './prolif.css';

const DEFAULT_CFG: ProlifWorkspaceConfig = {
  population: 'root',
  channel: '',
  generations: 8,
  autoG: false,
  widthMode: 'common',
  bins: 256,
  lockGen0: false,
  bgMode: 'none',
};

const UNSTIM_RE = /unstim|undiv|no[\s_-]*stim/i;
const UNSTAIN_RE = /unstain|unlabel|blank/i;

/** Suggest a likely CFSE / CellTrace / fluorescence channel from loaded samples. */
function pickProlifChannel(ws: Workspace): string {
  const chans = allChannels(ws);
  if (!chans.length) return '';
  const cfseRe = /cfse|ctv|cell\s*trace|violet|fitc|b525|bl1|fl1|v450|bv421|pacific\s*blue|ef450|far\s*red/i;
  for (const c of chans) {
    const label = `${c.name} ${channelDisplayName(ws, c.name, 'label')}`;
    if (cfseRe.test(label) && !isScatterOrTime(c.name)) return c.name;
  }
  const fl = chans.find((c) => !isScatterOrTime(c.name) && !/-W$|width/i.test(c.name));
  return fl?.name ?? chans[0].name;
}

/** Build population options applicable to `sampleId` (excluding prolifGen child gates). */
function popOptionsForSample(ws: Workspace, sampleId: string | null | undefined): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [{ value: 'root', label: 'All Events' }];
  const walk = (parent: string | null, depth: number) => {
    for (const p of ws.populations.filter((x) => x.parentId === parent)) {
      if (p.prolifGen) continue;
      const ok = !sampleId || applies(ws, sampleId, p.id);
      if (ok) {
        out.push({ value: p.id, label: `${'\u2003'.repeat(depth)}${p.name}` });
      }
      walk(p.id, depth + 1);
    }
  };
  walk(null, 1);
  return out;
}

function fmtNum(v: number, digits = 2): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '–';
}

function fmtPct(v: number, digits = 1): string {
  return Number.isFinite(v) ? `${v.toFixed(digits)}%` : '–';
}

function fmtCount(v: number): string {
  return Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '–';
}

function fmtLinear(v: number): string {
  if (!Number.isFinite(v)) return '–';
  if (v >= 1000) return Math.round(v).toLocaleString('en-US');
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function meanSd(values: number[]): { mean: number; sd: number; n: number } {
  const valid = values.filter((v) => Number.isFinite(v));
  const n = valid.length;
  if (n === 0) return { mean: NaN, sd: NaN, n: 0 };
  const mean = valid.reduce((a, b) => a + b, 0) / n;
  if (n === 1) return { mean, sd: 0, n: 1 };
  const varSum = valid.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return { mean, sd: Math.sqrt(varSum / (n - 1)), n };
}

function gatherValues(src: Float32Array, idx: Uint32Array): Float32Array {
  if (idx.length === src.length) return src;
  const out = new Float32Array(idx.length);
  for (let i = 0; i < idx.length; i++) out[i] = src[idx[i]];
  return out;
}

/** Interactive Step 1 canvas: unstimulated control histogram + single-peak model + draggable G0 gate. */
function ControlG0Canvas({
  model,
  g0Log10,
  pctInG0,
  lowCoverage,
  xTitle,
  onDragG0,
  onResetG0,
}: {
  model: ControlPeakModel;
  g0Log10: number;
  pctInG0: number;
  lowCoverage: boolean;
  xTitle: string;
  onDragG0: (newG0Linear: number) => void;
  onResetG0: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 680, h: 224 });
  const [hoverG0, setHoverG0] = useState(false);
  const draggingRef = useRef(false);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const upd = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    upd();
    const ro = new ResizeObserver(upd);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Plot frame geometry (shared between drawing and pointer hit-testing)
  const pad = { l: 54, r: 16, t: 22, b: 38 };
  const frW = Math.max(40, size.w - pad.l - pad.r);
  const frH = Math.max(40, size.h - pad.t - pad.b);
  const minLog = Math.min(model.histogram.minX, g0Log10 - 0.25);
  const maxLog = Math.max(model.histogram.maxX, g0Log10 + 0.35);
  const spanLog = Math.max(1e-4, maxLog - minLog);
  const mapX = (logV: number) => pad.l + ((logV - minLog) / spanLog) * frW;
  const unmapX = (px: number) => minLog + ((px - pad.l) / frW) * spanLog;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { w, h } = size;
    const scale = fitCanvasScale(w, h, dpr);
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    const { edges, counts } = model.histogram;
    const B = counts.length;
    let maxY = 1;
    for (let b = 0; b < B; b++) {
      if (counts[b] > maxY) maxY = counts[b];
      if (model.expected[b] > maxY) maxY = model.expected[b];
    }
    const yMax = maxY * 1.18;
    const mapY = (cnt: number) => pad.t + frH - (Math.max(0, cnt) / yMax) * frH;

    // Clipped plot interior
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, pad.t, frW, frH);
    ctx.clip();

    // Shaded G0 gate region [g0Log10, +Inf)
    const xG0 = Math.max(pad.l, Math.min(pad.l + frW, mapX(g0Log10)));
    ctx.fillStyle = lowCoverage ? 'rgba(220, 38, 38, 0.08)' : 'rgba(37, 99, 235, 0.08)';
    ctx.fillRect(xG0, pad.t, pad.l + frW - xG0, frH);

    // Observed histogram step polygon
    ctx.beginPath();
    ctx.moveTo(mapX(edges[0]), pad.t + frH);
    for (let b = 0; b < B; b++) {
      const x0 = mapX(edges[b]);
      const x1 = mapX(edges[b + 1]);
      const y = mapY(counts[b]);
      ctx.lineTo(x0, y);
      ctx.lineTo(x1, y);
    }
    ctx.lineTo(mapX(edges[B]), pad.t + frH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(100, 116, 139, 0.18)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.75)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Fitted single-peak control Gaussian model (soft blue fill + solid curve)
    ctx.beginPath();
    ctx.moveTo(mapX(edges[0]), pad.t + frH);
    for (let b = 0; b < B; b++) {
      const xm = mapX(0.5 * (edges[b] + edges[b + 1]));
      ctx.lineTo(xm, mapY(model.expected[b]));
    }
    ctx.lineTo(mapX(edges[B]), pad.t + frH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
    ctx.fill();

    ctx.beginPath();
    for (let b = 0; b < B; b++) {
      const xm = mapX(0.5 * (edges[b] + edges[b + 1]));
      const ym = mapY(model.expected[b]);
      if (b === 0) ctx.moveTo(xm, ym);
      else ctx.lineTo(xm, ym);
    }
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Control peak center mu_0 dashed marker
    const xMu = mapX(model.stats.mu);
    if (xMu >= pad.l && xMu <= pad.l + frW) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(37, 99, 235, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xMu, pad.t);
      ctx.lineTo(xMu, pad.t + frH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#475569';
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`μ₀`, xMu, pad.t + 3);
    }

    // Advisory guide (mu_0 - 2.5*sigma_0) when G0 has been moved away from it
    const xGuide = mapX(model.defaultG0Log10);
    if (Math.abs(xGuide - xG0) > 4 && xGuide >= pad.l && xGuide <= pad.l + frW) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = 'rgba(124, 58, 237, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xGuide, pad.t);
      ctx.lineTo(xGuide, pad.t + frH);
      ctx.stroke();
      ctx.restore();
    }

    // G0 top bracket spanning [xG0, right edge]
    const g0Color = lowCoverage ? '#dc2626' : '#2563eb';
    const bracketY = pad.t + 20;
    ctx.strokeStyle = g0Color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(xG0, bracketY);
    ctx.lineTo(pad.l + frW - 2, bracketY);
    ctx.moveTo(xG0, bracketY - 5);
    ctx.lineTo(xG0, bracketY + 5);
    ctx.stroke();

    // G0 label above bracket
    const g0Label = Number.isFinite(pctInG0) ? `G0  ${pctInG0.toFixed(1)}%` : 'G0';
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const lblX = Math.min(pad.l + frW - 44, Math.max(xG0 + 36, 0.5 * (xG0 + pad.l + frW)));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(g0Label, lblX + 1, bracketY - 4);
    ctx.fillStyle = g0Color;
    ctx.fillText(g0Label, lblX, bracketY - 4);

    // Draggable vertical G0 boundary line
    ctx.strokeStyle = g0Color;
    ctx.lineWidth = hoverG0 || draggingRef.current ? 2.4 : 1.8;
    ctx.beginPath();
    ctx.moveTo(xG0, pad.t);
    ctx.lineTo(xG0, pad.t + frH);
    ctx.stroke();

    // Crisp grab handle on G0 boundary
    const handleY = pad.t + frH * 0.5;
    ctx.fillStyle = g0Color;
    ctx.fillRect(xG0 - 4, handleY - 12, 8, 24);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xG0 - 1.5, handleY - 5);
    ctx.lineTo(xG0 - 1.5, handleY + 5);
    ctx.moveTo(xG0 + 1.5, handleY - 5);
    ctx.lineTo(xG0 + 1.5, handleY + 5);
    ctx.stroke();

    // Legend / readout inside upper-left corner
    ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#334155';
    ctx.fillText(`Control model · μ₀ ${model.stats.mu.toFixed(3)} · σ₀ ${model.stats.sigma.toFixed(3)}`, pad.l + 8, pad.t + 6);
    ctx.fillStyle = g0Color;
    ctx.fillText(`G0 ≥ ${fmtLinear(Math.pow(10, g0Log10))} (10^${g0Log10.toFixed(2)})`, pad.l + 8, pad.t + 21);

    ctx.restore();

    // Crisp 1px plot border
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad.l + 0.5, pad.t + 0.5, frW, frH);

    // Y-axis ticks & title
    const yScale: ScaleDef = { type: 'linear', min: 0, max: yMax };
    const yTicks = computeTicks(yScale, { target: 4 }).filter((t) => t.u >= -1e-9 && t.u <= 1 + 1e-9);
    ctx.fillStyle = '#334155';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const t of yTicks) {
      const y = pad.t + (1 - t.u) * frH;
      ctx.beginPath();
      ctx.moveTo(pad.l - (t.major ? 4 : 2), y);
      ctx.lineTo(pad.l, y);
      ctx.stroke();
      if (t.major && t.label) {
        ctx.fillText(t.label.base, pad.l - 6, y);
      }
    }
    ctx.save();
    ctx.translate(13, pad.t + frH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#334155';
    ctx.font = '10.5px sans-serif';
    ctx.fillText('Count', 0, 0);
    ctx.restore();

    // X-axis log10 ticks & title
    const xScale: ScaleDef = { type: 'log', min: Math.pow(10, minLog), max: Math.pow(10, maxLog) };
    const xTicks = computeTicks(xScale, { target: Math.max(3, Math.round(frW / 70)) }).filter((t) => t.u >= -1e-9 && t.u <= 1 + 1e-9);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    let lastLabelRight = -1e9;
    for (const t of xTicks) {
      const x = pad.l + t.u * frW;
      ctx.beginPath();
      ctx.moveTo(x, pad.t + frH);
      ctx.lineTo(x, pad.t + frH + (t.major ? 4 : 2));
      ctx.stroke();
      if (t.major && t.label) {
        const txt = t.label.exp !== undefined ? `${t.label.base}^${t.label.exp}` : t.label.base;
        const tw = ctx.measureText(txt).width;
        if (x - tw / 2 > lastLabelRight + 6) {
          ctx.fillStyle = '#334155';
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(txt, x, pad.t + frH + 6);
          lastLabelRight = x + tw / 2;
        }
      }
    }
    ctx.fillStyle = '#334155';
    ctx.font = '10.5px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(xTitle, pad.l + frW / 2, h - 3);
  }, [model, g0Log10, pctInG0, lowCoverage, xTitle, size, hoverG0, minLog, maxLog, frW, frH]);

  const clientXToG0Linear = (clientX: number): number => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return Math.pow(10, g0Log10);
    const px = Math.max(pad.l + 4, Math.min(pad.l + frW - 4, clientX - rect.left));
    const logV = Math.max(minLog + 0.05, Math.min(maxLog - 0.05, unmapX(px)));
    return Math.pow(10, logV);
  };

  const isNearG0 = (clientX: number): boolean => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return false;
    const px = clientX - rect.left;
    return Math.abs(px - mapX(g0Log10)) <= 12;
  };

  return (
    <div className="prolif-ctrl-canvas-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        style={{ cursor: draggingRef.current || hoverG0 ? 'ew-resize' : 'crosshair' }}
        aria-label="Unstimulated control peak model and draggable G0 gate"
        onPointerDown={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          if (px < pad.l || px > pad.l + frW || py < pad.t || py > pad.t + frH) return;
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          onDragG0(clientXToG0Linear(e.clientX));
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) {
            onDragG0(clientXToG0Linear(e.clientX));
          } else {
            setHoverG0(isNearG0(e.clientX));
          }
        }}
        onPointerUp={(e) => {
          if (draggingRef.current) {
            draggingRef.current = false;
            try {
              e.currentTarget.releasePointerCapture(e.pointerId);
            } catch {
              // ignore if pointer already released
            }
            useStore.getState().breakGroup();
          }
        }}
        onPointerLeave={() => {
          if (!draggingRef.current) setHoverG0(false);
        }}
        onDoubleClick={() => onResetG0()}
      />
    </div>
  );
}

type BottomTab = 'generations' | 'samples' | 'bic';

export function ProliferationView({ openFcs }: { openFcs: () => void }) {
  const ws = useStore((s) => s.ws);
  const ui = useStore((s) => s.ui);
  useStore((s) => s.ui.dataVersion);
  const st = useStore.getState();

  const loadedSamples = useMemo(() => ws.samples.filter((s) => engine.has(s.id)), [ws.samples, ui.dataVersion]);
  const defaultChannel = useMemo(() => pickProlifChannel(ws), [ws.samples, ws.channelLabels, ws.derived]);

  // Merge persisted workspace config with defaults
  const cfg: ProlifWorkspaceConfig = useMemo(() => {
    const raw = ws.proliferation;
    const chans = allChannels(ws).map((c) => c.name);
    const channel = raw?.channel && chans.includes(raw.channel) ? raw.channel : defaultChannel;
    const popValid =
      raw?.population === 'root' || (raw?.population && ws.populations.some((p) => p.id === raw.population));
    const ctrlPopValid =
      raw?.controlPopId === 'root' || (raw?.controlPopId && ws.populations.some((p) => p.id === raw.controlPopId));
    return {
      ...DEFAULT_CFG,
      ...raw,
      population: popValid ? raw!.population : 'root',
      controlPopId: ctrlPopValid ? raw!.controlPopId : undefined,
      channel,
    };
  }, [ws.proliferation, ws.populations, ws.samples, defaultChannel]);

  const upCfg = (patch: Partial<ProlifWorkspaceConfig>) => {
    st.update((w) => {
      const next: ProlifWorkspaceConfig = { ...cfg, ...patch };
      w.proliferation = next;
    });
  };

  // Detect likely unstimulated control & unstained samples by name for 1-click / initial setup
  const suggestedControl = useMemo(
    () => loadedSamples.find((s) => UNSTIM_RE.test(s.name) && !UNSTAIN_RE.test(s.name)) ?? null,
    [loadedSamples],
  );
  const suggestedBg = useMemo(
    () => loadedSamples.find((s) => UNSTAIN_RE.test(s.name)) ?? null,
    [loadedSamples],
  );

  // Auto-initialize workspace proliferation config once on first visit with loaded samples
  const autoInitRef = useRef(false);
  useEffect(() => {
    if (loadedSamples.length === 0 || ws.proliferation || !defaultChannel || autoInitRef.current) return;
    autoInitRef.current = true;
    const ctrl = suggestedControl;
    const bg = suggestedBg && suggestedBg.id !== ctrl?.id ? suggestedBg : null;
    const firstStim =
      loadedSamples.find((s) => s.id !== ctrl?.id && s.id !== bg?.id) ?? loadedSamples[0];

    const ctrlPop = ctrl
      ? inferParentPopForSample(ws, ctrl.id, defaultChannel, 'root', { discoverFromPlots: true })
      : undefined;
    const bgPop = bg
      ? inferParentPopForSample(ws, bg.id, defaultChannel, 'root', { discoverFromPlots: true })
      : undefined;
    const stimPop = firstStim
      ? inferParentPopForSample(ws, firstStim.id, defaultChannel, 'root', { discoverFromPlots: true })
      : 'root';

    st.update((w) => {
      w.proliferation = {
        ...DEFAULT_CFG,
        channel: defaultChannel,
        population: stimPop,
        controlSampleId: ctrl?.id,
        controlPopId: ctrlPop,
        lockGen0: !!ctrl,
        bgMode: bg ? 'control' : 'none',
        bgSampleId: bg?.id,
        bgPopId: bgPop,
      };
    });
    if (firstStim && firstStim.id !== ui.activeSampleId) {
      st.setUI({ activeSampleId: firstStim.id });
    }
    // Seed G0 on control + G0..Gn on stimulated tubes automatically when a control was detected
    if (ctrl && ctrlPop) {
      const raw = engine.raw(useStore.getState().ws, ctrl.id, defaultChannel);
      if (raw) {
        const idx = engine.population(useStore.getState().ws, ctrl.id, ctrlPop);
        const cModel = fitControlPeakModel(gatherValues(raw, idx), 128);
        if (cModel) {
          const curWs = useStore.getState().ws;
          const stimPopIds = loadedSamples
            .filter((s) => s.id !== ctrl.id && s.id !== bg?.id)
            .map((s) => {
              const p = inferParentPopForSample(curWs, s.id, defaultChannel, stimPop, { discoverFromPlots: true });
              return p === 'root' ? null : p;
            });
          syncControlG0AndGenerations({
            controlSampleId: ctrl.id,
            controlPopId: ctrlPop === 'root' ? null : ctrlPop,
            stimPopIds: stimPopIds.length ? stimPopIds : [stimPop === 'root' ? null : stimPop],
            channel: defaultChannel,
            g0MinLinear: cModel.defaultG0Linear,
            generations: DEFAULT_CFG.generations,
            state: 'model',
          });
        }
      }
    }
  }, [loadedSamples, ws.proliferation, defaultChannel, suggestedControl, suggestedBg]);

  // Separate control vs stimulated sample lists
  const controlSample = useMemo(
    () => (cfg.controlSampleId ? loadedSamples.find((s) => s.id === cfg.controlSampleId) ?? null : null),
    [loadedSamples, cfg.controlSampleId],
  );
  const stimSamples = useMemo(() => {
    const nonCtrl = loadedSamples.filter((s) => !isProlifControlSample(ws, s.id));
    return nonCtrl.length > 0 ? nonCtrl : loadedSamples;
  }, [loadedSamples, ws]);

  // Step 2 inspected stimulated sample (prefer activeSampleId if it is a stimulated sample, else first stim sample)
  const stimSample = useMemo(
    () => stimSamples.find((s) => s.id === ui.activeSampleId) ?? stimSamples[0] ?? null,
    [stimSamples, ui.activeSampleId],
  );

  // Resolve effective parent populations for Step 1 (Control) and Step 2 (Stimulated)
  const effectiveControlPop = useMemo(() => {
    if (!controlSample || !cfg.channel) return 'root';
    return inferParentPopForSample(ws, controlSample.id, cfg.channel, cfg.controlPopId ?? cfg.population, {
      discoverFromPlots: !cfg.controlPopId,
    });
  }, [ws, controlSample, cfg.channel, cfg.controlPopId, cfg.population]);

  const effectiveStimPop = useMemo(() => {
    if (!stimSample || !cfg.channel) return 'root';
    return inferParentPopForSample(ws, stimSample.id, cfg.channel, cfg.population, { discoverFromPlots: false });
  }, [ws, stimSample, cfg.channel, cfg.population]);

  // Helper: collect all stimulated parent populations across all stimulated tubes
  const allStimParentPopIds = useMemo(() => {
    if (!cfg.channel) return [] as (string | null)[];
    const set = new Set<string | null>();
    set.add(effectiveStimPop === 'root' ? null : effectiveStimPop);
    for (const s of stimSamples) {
      const p = inferParentPopForSample(ws, s.id, cfg.channel, cfg.population, { discoverFromPlots: true });
      set.add(p === 'root' ? null : p);
    }
    return [...set];
  }, [ws, stimSamples, cfg.channel, cfg.population, effectiveStimPop]);

  const [bottomTab, setBottomTab] = useState<BottomTab>('generations');
  const [bootstrap, setBootstrap] = useState<{ key: string; ci: ProlifBootstrapCI } | null>(null);
  const [bootRunning, setBootRunning] = useState(false);
  const bootAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      bootAbortRef.current?.abort();
    };
  }, []);

  // Step 1: Unstimulated control peak model & G0 gate state
  const controlPeakData = useMemo(() => {
    if (!controlSample || !cfg.channel || !engine.has(controlSample.id)) return null;
    const raw = engine.raw(ws, controlSample.id, cfg.channel);
    if (!raw) return null;
    const idx = engine.population(ws, controlSample.id, effectiveControlPop);
    const vals = gatherValues(raw, idx);
    const model = fitControlPeakModel(vals, 128);
    if (!model) return null;
    return { vals, model };
  }, [ws, controlSample, effectiveControlPop, cfg.channel, ui.dataVersion]);

  const controlG0Gate = useMemo(() => {
    if (!controlSample || !cfg.channel) return null;
    return findControlG0Gate(ws, effectiveControlPop === 'root' ? null : effectiveControlPop, cfg.channel);
  }, [ws, controlSample, effectiveControlPop, cfg.channel]);

  const currentG0Linear = useMemo(() => {
    if (controlG0Gate && controlG0Gate.gate.type === 'range' && Number.isFinite(controlG0Gate.gate.min) && controlG0Gate.gate.min > 0) {
      return controlG0Gate.gate.min;
    }
    return controlPeakData?.model.defaultG0Linear ?? null;
  }, [controlG0Gate, controlPeakData]);

  const currentG0Log10 = currentG0Linear && currentG0Linear > 0 ? Math.log10(currentG0Linear) : null;

  const controlGuideLive = useMemo(() => {
    if (!controlPeakData || !currentG0Linear) return null;
    return computeControlGuide(controlPeakData.model.stats, controlPeakData.vals, currentG0Linear);
  }, [controlPeakData, currentG0Linear]);

  // Compute resolved background floor x_bg (log10)
  const resolvedBgFloor = useMemo(() => {
    if (cfg.bgMode === 'manual' && typeof cfg.bgManual === 'number' && Number.isFinite(cfg.bgManual)) {
      return cfg.bgManual;
    }
    if (cfg.bgMode === 'control' && cfg.bgSampleId && cfg.channel && engine.has(cfg.bgSampleId)) {
      const raw = engine.raw(ws, cfg.bgSampleId, cfg.channel);
      if (!raw) return null;
      const bgPop = inferParentPopForSample(ws, cfg.bgSampleId, cfg.channel, cfg.bgPopId ?? 'root');
      const idx = engine.population(ws, cfg.bgSampleId, bgPop);
      const stats = computeControlStats(gatherValues(raw, idx));
      return stats ? stats.mu : null;
    }
    return null;
  }, [ws, cfg.bgMode, cfg.bgManual, cfg.bgSampleId, cfg.bgPopId, cfg.channel, ui.dataVersion]);

  // Step 2: Fit stimulated sample through FlowState Engine
  const fit: ProlifFitResult | null = useMemo(() => {
    if (!stimSample || !cfg.channel) return null;
    return engine.proliferation(ws, stimSample.id, effectiveStimPop, cfg.channel);
  }, [ws, stimSample, effectiveStimPop, cfg.channel, cfg, ui.dataVersion]);

  const gateSummary = useMemo(() => {
    if (!stimSample || !cfg.channel) return null;
    return engine.prolifGateSummary(ws, stimSample.id, effectiveStimPop, cfg.channel);
  }, [ws, stimSample, effectiveStimPop, cfg.channel, ws.populations, ui.dataVersion]);

  const indicesSource = cfg.indicesSource ?? 'model';
  const activeIndices =
    indicesSource === 'gates' && gateSummary?.gateIndices
      ? gateSummary.gateIndices.indices
      : fit?.ok
        ? fit.indices
        : null;
  const parentCount = stimSample ? engine.count(ws, stimSample.id, effectiveStimPop) : 0;
  const totalEventCount = stimSample ? engine.eventCount(stimSample.id) : 0;

  const genGates = useMemo(
    () => (cfg.channel ? findProlifGenGates(ws, effectiveStimPop, cfg.channel) : []),
    [ws, effectiveStimPop, cfg.channel],
  );
  const gatesLocked = genGates.length > 0 && genGates.every((g) => g.prolifGen?.locked);

  // Build live gate overlays for Step 2 canvas
  const step2GateOverlays: ProlifGateOverlaySpec[] = useMemo(() => {
    if (!genGates.length || !stimSample) return [];
    return genGates.map((g, idx) => {
      const geom = g.overrides?.[stimSample.id] ?? g.gate;
      const minLin = geom.type === 'range' ? geom.min : -Infinity;
      const maxLin = geom.type === 'range' ? geom.max : Infinity;
      const cnt = gateSummary && idx < gateSummary.counts.length ? gateSummary.counts[idx] : undefined;
      const pctParent = cnt !== undefined && parentCount > 0 ? (100 * cnt) / parentCount : undefined;
      return {
        name: g.name,
        minLog10: Number.isFinite(minLin) && minLin > 0 ? Math.log10(minLin) : -Infinity,
        maxLog10: Number.isFinite(maxLin) && maxLin > 0 ? Math.log10(maxLin) : Infinity,
        color: g.color || GEN_GATE_PALETTE[idx % GEN_GATE_PALETTE.length],
        pctParent,
      };
    });
  }, [genGates, stimSample, gateSummary, parentCount]);

  // Unique key for current fit so stale bootstrap CIs clear when settings/sample change
  const fitKey = useMemo(() => {
    if (!stimSample || !fit) return '';
    return `${stimSample.id}|${effectiveStimPop}|${cfg.channel}|${cfg.generations}|${cfg.autoG}|${cfg.widthMode}|${cfg.bins}|${cfg.controlSampleId ?? ''}|${effectiveControlPop}|${cfg.lockGen0}|${cfg.bgMode}|${cfg.bgSampleId ?? ''}|${cfg.bgPopId ?? ''}|${cfg.bgManual ?? ''}|${fit.nll.toFixed(6)}`;
  }, [stimSample, effectiveStimPop, effectiveControlPop, fit, cfg]);

  const activeBootstrap = bootstrap && bootstrap.key === fitKey ? bootstrap.ci : null;

  const resolvePopForTableSample = (sid: string) => {
    if (!cfg.channel) return 'root';
    const pref = sid === cfg.controlSampleId ? effectiveControlPop : cfg.population;
    return inferParentPopForSample(ws, sid, cfg.channel, pref, { discoverFromPlots: true });
  };

  // All-sample fits (computed when viewing Samples & Groups tab or exporting)
  const sampleFits = useMemo(() => {
    if (bottomTab !== 'samples' || !cfg.channel) return null;
    return loadedSamples.map((s) => ({
      sample: s,
      fit: engine.proliferation(ws, s.id, resolvePopForTableSample(s.id), cfg.channel),
    }));
  }, [bottomTab, loadedSamples, ws, cfg, effectiveControlPop, ui.dataVersion]);

  const computeAllFitsNow = () =>
    loadedSamples.map((s) => ({
      sample: s,
      fit: engine.proliferation(ws, s.id, resolvePopForTableSample(s.id), cfg.channel),
    }));

  // Build ProlifPanel for Step 2 live canvas and static worksheet figure insertion
  const ctrlPopLabel = effectiveControlPop === 'root' ? 'All Events' : popPath(ws, effectiveControlPop);
  const popLabel = effectiveStimPop === 'root' ? 'All Events' : popPath(ws, effectiveStimPop);
  const chanLabel = cfg.channel ? channelDisplayName(ws, cfg.channel, 'both') : '';

  const previewPanel = useMemo(() => {
    if (!fit || !fit.ok || !stimSample) return null;
    return buildProlifPanel(fit, {
      title: `${stimSample.name} — ${popLabel}`,
      xTitle: chanLabel ? `${chanLabel} (log10)` : 'Fluorescence (log10)',
      backgroundFloor: resolvedBgFloor,
      source: `Proliferation (dye dilution model) · ${stimSample.name} · ${popLabel} · ${chanLabel}`,
    });
  }, [fit, stimSample, popLabel, chanLabel, resolvedBgFloor]);

  // Render Step 2 stimulated canvas
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasSize, setCanvasSize] = useState({ w: 680, h: 336 });

  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el) return;
    const updateSize = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) {
        setCanvasSize({ w: Math.round(r.width), h: Math.round(r.height) });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loadedSamples.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { w, h } = canvasSize;
    const scale = fitCanvasScale(w, h, dpr);
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!previewPanel) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#64748b';
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        fit && !fit.ok ? fit.error ?? 'Insufficient positive events for proliferation fit.' : 'Select a stimulated sample and fluorescence channel to fit.',
        w / 2,
        h / 2,
      );
      return;
    }

    const tempItem = newProlifItem(previewPanel, 0, 0, w, h, 9.5);
    tempItem.bg = 'white';
    const painter = new CanvasPainter(ctx, scale);
    renderProlifPanel(
      painter,
      tempItem,
      {
        ws,
        engine,
        activeSampleId: stimSample?.id ?? null,
        selectedPopId: null,
        rasterScale: scale,
        makeCanvas: (cw, ch) => {
          const c = document.createElement('canvas');
          c.width = cw;
          c.height = ch;
          return c;
        },
      },
      step2GateOverlays,
    );
  }, [previewPanel, fit, canvasSize, ws, stimSample, step2GateOverlays]);

  // Step 1 Handlers
  const selectControlSample = (nextCtrlId: string) => {
    if (!nextCtrlId) {
      upCfg({ controlSampleId: undefined, controlPopId: undefined, lockGen0: false });
      return;
    }
    const nextCtrlPop = inferParentPopForSample(ws, nextCtrlId, cfg.channel, cfg.controlPopId ?? cfg.population, {
      discoverFromPlots: true,
    });
    // Ensure Step 2 shows a stimulated sample (not the newly selected control)
    const nextStim = loadedSamples.find((s) => s.id !== nextCtrlId && s.id !== cfg.bgSampleId) ?? null;
    const nextStimPop = nextStim
      ? inferParentPopForSample(ws, nextStim.id, cfg.channel, cfg.population, { discoverFromPlots: true })
      : cfg.population;

    upCfg({
      controlSampleId: nextCtrlId,
      controlPopId: nextCtrlPop,
      population: nextStimPop,
      lockGen0: true,
    });
    if (nextStim && ui.activeSampleId === nextCtrlId) {
      st.setUI({ activeSampleId: nextStim.id });
    }
    // Automatically place G0 from control model & cascade to stimulated tubes
    const curWs = useStore.getState().ws;
    const raw = cfg.channel ? engine.raw(curWs, nextCtrlId, cfg.channel) : null;
    if (raw && cfg.channel) {
      const idx = engine.population(curWs, nextCtrlId, nextCtrlPop);
      const model = fitControlPeakModel(gatherValues(raw, idx), 128);
      if (model) {
        const targets = loadedSamples
          .filter((s) => s.id !== nextCtrlId && s.id !== cfg.bgSampleId)
          .map((s) => {
            const p = inferParentPopForSample(curWs, s.id, cfg.channel, nextStimPop, { discoverFromPlots: true });
            return p === 'root' ? null : p;
          });
        syncControlG0AndGenerations({
          controlSampleId: nextCtrlId,
          controlPopId: nextCtrlPop === 'root' ? null : nextCtrlPop,
          stimPopIds: targets.length ? targets : [nextStimPop === 'root' ? null : nextStimPop],
          channel: cfg.channel,
          g0MinLinear: model.defaultG0Linear,
          generations: cfg.generations,
          state: 'model',
        });
      }
    }
  };

  const selectControlGate = (nextPopId: string) => {
    upCfg({ controlPopId: nextPopId });
    if (!controlSample || !cfg.channel) return;
    const curWs = useStore.getState().ws;
    const raw = engine.raw(curWs, controlSample.id, cfg.channel);
    if (!raw) return;
    const idx = engine.population(curWs, controlSample.id, nextPopId);
    const model = fitControlPeakModel(gatherValues(raw, idx), 128);
    if (model) {
      syncControlG0AndGenerations({
        controlSampleId: controlSample.id,
        controlPopId: nextPopId === 'root' ? null : nextPopId,
        stimPopIds: allStimParentPopIds,
        channel: cfg.channel,
        g0MinLinear: model.defaultG0Linear,
        generations: cfg.generations,
        state: 'model',
      });
    }
  };

  const handleDragControlG0 = (newG0Linear: number) => {
    if (!controlSample || !cfg.channel || !(newG0Linear > 0)) return;
    syncControlG0AndGenerations({
      controlSampleId: controlSample.id,
      controlPopId: effectiveControlPop === 'root' ? null : effectiveControlPop,
      stimPopIds: allStimParentPopIds,
      channel: cfg.channel,
      g0MinLinear: newG0Linear,
      generations: cfg.generations,
      state: 'manual',
      historyKey: `prolif-ctrl-g0:${cfg.channel}`,
    });
  };

  const handleResetControlG0 = () => {
    if (!controlSample || !cfg.channel || !controlPeakData) return;
    syncControlG0AndGenerations({
      controlSampleId: controlSample.id,
      controlPopId: effectiveControlPop === 'root' ? null : effectiveControlPop,
      stimPopIds: allStimParentPopIds,
      channel: cfg.channel,
      g0MinLinear: controlPeakData.model.defaultG0Linear,
      generations: cfg.generations,
      state: 'model',
    });
    st.toast('Reset control G0 to μ₀ − 2.5σ₀ and updated all stimulated generation gates.', 'success');
  };

  // Step 2 Handlers
  const selectStimSample = (sid: string) => {
    st.setUI({ activeSampleId: sid });
    if (cfg.channel && !applies(ws, sid, cfg.population)) {
      const nextPop = inferParentPopForSample(ws, sid, cfg.channel, cfg.population, { discoverFromPlots: true });
      upCfg({ population: nextPop });
    }
  };

  const handleGenerationsChange = (nextG: number) => {
    const clamped = Math.max(3, Math.min(12, Math.round(nextG)));
    upCfg({ generations: clamped, autoG: false });
    if (controlSample && cfg.channel && currentG0Linear) {
      syncControlG0AndGenerations({
        controlSampleId: controlSample.id,
        controlPopId: effectiveControlPop === 'root' ? null : effectiveControlPop,
        stimPopIds: allStimParentPopIds,
        channel: cfg.channel,
        g0MinLinear: currentG0Linear,
        generations: clamped,
        state: controlG0Gate?.prolifGen?.loState ?? 'model',
      });
    }
  };

  // Actions
  const runBootstrap = async () => {
    if (!fit || !fit.ok) return;
    bootAbortRef.current?.abort();
    const ac = new AbortController();
    bootAbortRef.current = ac;
    setBootRunning(true);
    try {
      const ci = await runProlifBootstrapJob(fit, { replicates: 200, signal: ac.signal });
      if (!ac.signal.aborted) {
        setBootstrap({ key: fitKey, ci });
        st.toast(`Parametric bootstrap complete (${ci.successful}/${ci.replicates} replicates).`, 'success');
      }
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        st.toast('Bootstrap failed to complete.', 'error');
      }
    } finally {
      if (!ac.signal.aborted) setBootRunning(false);
    }
  };

  const cancelBootstrap = () => {
    bootAbortRef.current?.abort();
    setBootRunning(false);
  };

  const addControlAndStimToSheet = () => {
    const sheet = ws.worksheets.find((s) => s.id === ui.activeSheetId) ?? ws.worksheets[0];
    if (!sheet || !cfg.channel) return;
    const created = addProlifControlAndStimPlots(sheet.id, {
      channel: cfg.channel,
      controlSampleId: controlSample?.id,
      controlPopId: effectiveControlPop,
      stimSampleIds: stimSamples.map((s) => s.id),
      stimPopId: effectiveStimPop,
      g0MinLinear: currentG0Linear,
    });
    if (created.length > 0) {
      st.setUI({ view: 'sheet' });
      const desc = controlSample
        ? `Control (G0 only) + ${Math.max(0, created.length - 1)} stimulated plot${created.length - 1 === 1 ? '' : 's'} (G0–G${cfg.generations - 1})`
        : `${created.length} proliferation plot${created.length === 1 ? '' : 's'}`;
      st.toast(`Added ${desc} to "${sheet.name}". Model curves can be toggled per plot in the Inspector.`, 'success');
    }
  };

  const addToSheet = () => {
    if (!previewPanel) return;
    const sheet = ws.worksheets.find((s) => s.id === ui.activeSheetId) ?? ws.worksheets[0];
    const w = Math.round(135 * MM);
    const h = Math.round(92 * MM);
    const { x, y } = findFreeSlot(sheet, w, h);
    const item = newProlifItem(previewPanel, x, y, w, h, bodyPt(ws, sheet));
    addItems(sheet.id, [item]);
    st.toast(`Added model + residuals figure to "${sheet.name}".`, 'success');
  };

  const addToStatsTable = () => {
    if (!cfg.channel) return;
    const G = fit?.ok ? fit.params.generations : cfg.generations;
    const cols: StatColumn[] = [
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifDI', channel: cfg.channel },
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifPctDivided', channel: cfg.channel },
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifPI', channel: cfg.channel },
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifEI', channel: cfg.channel },
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifRI', channel: cfg.channel },
      { id: uid('col'), population: effectiveStimPop, stat: 'prolifPctDividing', channel: cfg.channel },
    ];
    for (let i = 0; i < G; i++) {
      cols.push({ id: uid('col'), population: effectiveStimPop, stat: 'prolifGenCount', channel: cfg.channel, prolifGen: i });
    }
    for (const g of genGates) {
      cols.push({ id: uid('col'), population: g.id, stat: 'count' });
      cols.push({ id: uid('col'), population: g.id, stat: 'freqParent' });
      cols.push({ id: uid('col'), population: g.id, stat: 'freqTotal' });
    }
    const id = uid('tbl');
    const name = `Proliferation (${popLabel.split(' / ').pop()})`;
    st.update((w) => {
      w.tables.push({ id, name, sampleSet: 'all', columns: cols });
    });
    st.setUI({ activeTableId: id, view: 'tables' });
    st.toast(`Created statistics table "${name}" with proliferation indices and generation counts.`, 'success');
  };

  const buildSummaryExportRows = () => {
    const all = computeAllFitsNow();
    const maxG = Math.max(
      cfg.generations,
      ...all.map((r) => (r.fit?.ok ? r.fit.params.generations : 0)),
    );
    const header = [
      'Sample',
      'Group',
      'Status',
      'Division Index',
      '% Divided',
      'Proliferation Index',
      'Expansion Index',
      'Replication Index',
      '% Dividing',
      'G',
      'mu_0 (log10)',
      'sigma_0 (log10)',
      's (log10)',
      'R^2',
      'chi2_red',
      'N_modeled',
      'Excluded (<=0)',
      'Excluded (<bg)',
      ...Array.from({ length: maxG }, (_, i) => `Gen ${i} count`),
    ];
    const groupOf = (sid: string) => ws.groups.find((g) => g.sampleIds.includes(sid))?.name ?? '';
    const sampleRows: (string | number | null)[][] = all.map(({ sample, fit: f }) => {
      if (!f || !f.ok) {
        return [sample.name, groupOf(sample.id), 'Error', ...Array(15 + maxG).fill(null)];
      }
      const fin = (v: number) => (Number.isFinite(v) ? v : null);
      return [
        sample.name,
        groupOf(sample.id),
        f.unreliable ? 'Unreliable' : 'OK',
        fin(f.indices.divisionIndex),
        fin(f.indices.percentDivided),
        fin(f.indices.proliferationIndex),
        fin(f.indices.expansionIndex),
        fin(f.indices.replicationIndex),
        fin(f.indices.percentDividing),
        f.params.generations,
        fin(f.params.mu0),
        fin(f.params.sigma0),
        fin(f.params.s),
        fin(f.r2),
        fin(f.chi2Red),
        f.histogram.nModeled,
        f.histogram.nExcludedNonPositive,
        f.histogram.nExcludedBelowBg,
        ...Array.from({ length: maxG }, (_, i) => (i < f.params.areas.length ? f.params.areas[i] : null)),
      ];
    });

    const groupRows: (string | number | null)[][] = [];
    for (const g of ws.groups) {
      const members = all.filter((r) => g.sampleIds.includes(r.sample.id) && r.fit?.ok);
      if (!members.length) continue;
      const metrics = [
        meanSd(members.map((m) => m.fit!.indices.divisionIndex)),
        meanSd(members.map((m) => m.fit!.indices.percentDivided)),
        meanSd(members.map((m) => m.fit!.indices.proliferationIndex)),
        meanSd(members.map((m) => m.fit!.indices.expansionIndex)),
        meanSd(members.map((m) => m.fit!.indices.replicationIndex)),
        meanSd(members.map((m) => m.fit!.indices.percentDividing)),
      ];
      groupRows.push([
        `Group: ${g.name} (n=${members.length})`,
        ...metrics.flatMap((m) => [Number.isFinite(m.mean) ? m.mean : null, Number.isFinite(m.sd) ? m.sd : null]),
      ]);
    }
    return { header, sampleRows, groupRows };
  };

  const exportCsv = () => {
    const { header, sampleRows } = buildSummaryExportRows();
    const lines = [
      header.map(csvCell).join(','),
      ...sampleRows.map((row) =>
        row
          .map((v) => (v === null ? '' : typeof v === 'string' ? csvCell(v) : Number.isFinite(v) ? String(v) : ''))
          .join(','),
      ),
    ];
    saveFile(`${safeName(`proliferation_${chanLabel || 'model'}`)}.csv`, lines.join('\n'));
    st.toast('Exported proliferation metrics as CSV.', 'success');
  };

  const exportXlsx = () => {
    const { header, sampleRows, groupRows } = buildSummaryExportRows();
    const sheets: { name: string; rows: (string | number | null)[][]; header?: boolean }[] = [
      { name: 'Samples', rows: [header, ...sampleRows], header: true },
    ];
    if (groupRows.length) {
      sheets.push({
        name: 'Group Summary',
        rows: [
          [
            'Group',
            'DI Mean',
            'DI SD',
            '%Div Mean',
            '%Div SD',
            'PI Mean',
            'PI SD',
            'EI Mean',
            'EI SD',
            'RI Mean',
            'RI SD',
            '%Dividing Mean',
            '%Dividing SD',
          ],
          ...groupRows,
        ],
        header: true,
      });
    }
    if (fit?.ok && stimSample) {
      sheets.push({
        name: 'Active Generations',
        rows: [
          ['Generation', 'Peak Center mu_i (log10)', 'Peak Width sigma_i (log10)', 'Count N_i', '% of Total', 'Precursors P_i'],
          ...fit.indices.generations.map((g) => [g.generation, g.mu, g.sigma, g.count, g.percentOfTotal, g.precursors]),
        ],
        header: true,
      });
    }
    saveFile(`${safeName(`proliferation_${chanLabel || 'model'}`)}.xlsx`, writeXlsxBook(sheets));
    st.toast('Exported proliferation workbook (.xlsx).', 'success');
  };

  const controlPops = useMemo(() => popOptionsForSample(ws, controlSample?.id), [ws, controlSample?.id]);
  const stimPops = useMemo(() => popOptionsForSample(ws, stimSample?.id), [ws, stimSample?.id]);
  const bgPops = useMemo(() => popOptionsForSample(ws, cfg.bgSampleId), [ws, cfg.bgSampleId]);
  const sampleOpts = useMemo(() => loadedSamples.map((s) => ({ value: s.id, label: s.name })), [loadedSamples]);
  const optionalSampleOpts = useMemo(() => [{ value: '', label: 'None' }, ...sampleOpts], [sampleOpts]);
  const stimSampleOpts = useMemo(() => stimSamples.map((s) => ({ value: s.id, label: s.name })), [stimSamples]);

  // Empty state: local FCS and CSV upload only
  if (!loadedSamples.length) {
    return (
      <div className="doc-view prolif-view">
        <div className="prolif-header">
          <div className="prolif-title-block">
            <h2 className="prolif-title">Proliferation (dye dilution)</h2>
            <span className="prolif-disclaimer">Research use only — Verify against raw data / another tool.</span>
          </div>
          <div className="prolif-actions">
            <button className="btn sm primary" onClick={openFcs}>
              <Icon.fcs /> Open FCS / CSV files
            </button>
          </div>
        </div>
        <div className="card prolif-empty">
          <div className="card-head">
            <h3>Load CFSE or CellTrace data</h3>
          </div>
          <div className="card-body">
            <p style={{ marginTop: 0 }}>
              Open your unstimulated control and stimulated <b>.fcs</b>, <b>.lmd</b>, <b>.analysis</b>, or <b>.csv</b> files.
              Step 1 sets <b>G0</b> on the unstimulated control; Step 2 automatically derives generations <b>G0…Gn</b> across stimulated tubes.
            </p>
            <button className="btn primary" onClick={openFcs}>
              <Icon.fcs /> Open local files
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="doc-view prolif-view">
      {/* Header bar */}
      <div className="prolif-header">
        <div className="prolif-title-block">
          <h2 className="prolif-title">Proliferation (dye dilution)</h2>
          <span className="prolif-disclaimer">Research use only — Verify against raw data / another tool.</span>
        </div>
        <div className="prolif-actions">
          <button
            className="btn sm primary"
            disabled={!cfg.channel || !loadedSamples.length}
            onClick={addControlAndStimToSheet}
            title="Add Control plot (histogram + G0 gate only) and Stimulated plots (histogram + G0..Gn gates) to the worksheet"
          >
            <Icon.prolif /> Control + Stim plots on sheet
          </button>
          <button
            className="btn sm"
            disabled={!previewPanel}
            onClick={addToSheet}
            title="Add static fitted model + residuals figure panel to the active worksheet for SVG/PDF/PNG export"
          >
            <Icon.sheet /> Add model figure
          </button>
          <button
            className="btn sm"
            disabled={!cfg.channel}
            onClick={addToStatsTable}
            title="Create a Statistics table with DI, % Divided, PI, EI, RI, % Dividing, and per-generation counts"
          >
            <Icon.table /> Statistics table
          </button>
          <button className="btn sm" disabled={!cfg.channel} onClick={exportCsv}>
            CSV
          </button>
          <button className="btn sm" disabled={!cfg.channel} onClick={exportXlsx}>
            <Icon.export /> Excel
          </button>
          <button className="btn sm" onClick={openFcs} title="Open additional local FCS, LMD, or CSV files">
            <Icon.fcs /> Open files
          </button>
        </div>
      </div>

      {/* Main 2-step split console */}
      <div className="prolif-shell">
        {/* Left parameter inspector */}
        <div className="prolif-controls">
          {/* STEP 1: Unstimulated Control & G0 */}
          <div className="prolif-sec">
            <div className="prolif-sec-head">
              <h3 className="prolif-sec-title">Unstimulated Control &amp; G0</h3>
              <span className="prolif-sec-step">Step 1</span>
            </div>
            <Field label="Dye channel">
              <ChannelPicker
                value={cfg.channel}
                samples={loadedSamples.map((s) => s.id)}
                ariaLabel="Fluorescence dye channel"
                onChange={(v) => upCfg({ channel: v })}
              />
            </Field>
            <Field label="Control tube">
              <Sel
                value={cfg.controlSampleId ?? ''}
                ariaLabel="Unstimulated control tube"
                options={optionalSampleOpts}
                onChange={selectControlSample}
              />
            </Field>
            {controlSample ? (
              <>
                <Field label="Control gate">
                  <Sel
                    value={effectiveControlPop}
                    ariaLabel="Unstimulated control population"
                    options={controlPops}
                    onChange={selectControlGate}
                  />
                </Field>
                {currentG0Log10 !== null && (
                  <Field label="G0 edge (log₁₀)" title="Lower threshold of the undivided G0 gate in log10 fluorescence units">
                    <Num
                      value={Number(currentG0Log10.toFixed(3))}
                      min={0}
                      max={7}
                      step={0.02}
                      ariaLabel="G0 lower boundary in log10 units"
                      onChange={(v) => {
                        if (Number.isFinite(v)) handleDragControlG0(Math.pow(10, v));
                      }}
                    />
                  </Field>
                )}
                <Check
                  checked={cfg.lockGen0}
                  label="Anchor μ₀, σ₀ to control"
                  onChange={(v) => upCfg({ lockGen0: v })}
                />
                {controlPeakData ? (
                  <>
                    <div className={`prolif-ctrl-readout${controlGuideLive?.lowCoverageWarning ? ' warn' : ''}`}>
                      Control in G0: <strong>{controlGuideLive ? fmtPct(controlGuideLive.pctControlInG0, 1) : '–'}</strong>
                      {controlGuideLive?.lowCoverageWarning ? ' (< 95%)' : ''}
                      <br />
                      μ₀ = {controlPeakData.model.stats.mu.toFixed(3)} · σ₀ = {controlPeakData.model.stats.sigma.toFixed(3)} · n ={' '}
                      {controlPeakData.model.stats.nValid.toLocaleString('en-US')}
                    </div>
                    <div className="prolif-btn-row">
                      <button
                        className="btn sm"
                        onClick={handleResetControlG0}
                        title="Reset G0 lower edge to μ₀ − 2.5σ₀ and cascade across stimulated tubes"
                      >
                        Reset G0 (μ₀−2.5σ₀)
                      </button>
                      <button
                        className="btn sm"
                        onClick={() => {
                          if (applyControlG0ToAllSamples(effectiveStimPop, cfg.channel)) {
                            st.toast('Applied control G0 and cascaded G0–Gn across all stimulated tubes.', 'success');
                          }
                        }}
                        title="Propagate the current control G0 gate in exact 2-fold steps to every stimulated tube"
                      >
                        Apply G0 → Stimulated
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="hint" style={{ margin: '6px 0 0' }}>
                    No positive events in this control gate. Choose a different gate or dye channel.
                  </p>
                )}
              </>
            ) : (
              <p className="hint" style={{ margin: '4px 0 0' }}>
                Select an unstimulated control tube to set G0 first and auto-calculate stimulated generations.
              </p>
            )}
          </div>

          {/* STEP 2: Stimulated Tube & Generations */}
          <div className="prolif-sec">
            <div className="prolif-sec-head">
              <h3 className="prolif-sec-title">Stimulated &amp; Generations</h3>
              <span className="prolif-sec-step">Step 2</span>
            </div>
            <Field label="Stim. tube">
              <Sel
                value={stimSample?.id ?? ''}
                ariaLabel="Stimulated sample"
                options={stimSampleOpts}
                onChange={selectStimSample}
              />
            </Field>
            <Field label="Stim. gate">
              <Sel
                value={effectiveStimPop}
                ariaLabel="Stimulated parent population"
                options={stimPops}
                onChange={(v) => upCfg({ population: v })}
              />
            </Field>
            <Field label="Generations">
              <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
                <div style={{ flex: 1 }}>
                  <Num
                    value={cfg.generations}
                    min={3}
                    max={12}
                    step={1}
                    ariaLabel="Number of generations"
                    onChange={handleGenerationsChange}
                  />
                </div>
                <Check
                  checked={cfg.autoG}
                  label="Auto (BIC)"
                  onChange={(v) => upCfg({ autoG: v })}
                />
              </div>
            </Field>
            <Field label="Peak width" title="Common: σ_i = σ_0. Growing: σ_i = √(σ_0² + i·s²) for binomial partitioning noise.">
              <Seg
                value={cfg.widthMode}
                options={[
                  { value: 'common' as WidthMode, label: 'Common (σ₀)' },
                  { value: 'growing' as WidthMode, label: 'Growing (σ₀, s)' },
                ]}
                onChange={(v) => upCfg({ widthMode: v })}
              />
            </Field>
            <Field
              label="Indices from"
              title="Model areas integrate fitted overlapping Gaussians; Gate counts use hard generation gate boundaries."
            >
              <Seg
                value={indicesSource}
                options={[
                  { value: 'model' as const, label: 'Model areas' },
                  { value: 'gates' as const, label: 'Gate counts' },
                ]}
                onChange={(v) => upCfg({ indicesSource: v })}
              />
            </Field>
            <div className="prolif-btn-row">
              {controlSample && currentG0Linear ? (
                <button
                  className="btn sm"
                  onClick={() => {
                    syncControlG0AndGenerations({
                      controlSampleId: controlSample.id,
                      controlPopId: effectiveControlPop === 'root' ? null : effectiveControlPop,
                      stimPopIds: allStimParentPopIds,
                      channel: cfg.channel,
                      g0MinLinear: currentG0Linear,
                      generations: cfg.generations,
                      state: controlG0Gate?.prolifGen?.loState ?? 'manual',
                    });
                    st.toast('Synced G0–Gn generation gates from control G0.', 'success');
                  }}
                >
                  Sync gates from G0
                </button>
              ) : (
                <button
                  className="btn sm"
                  disabled={!fit?.ok || !stimSample}
                  onClick={() => {
                    if (stimSample && syncProlifGenerationGates(stimSample.id, effectiveStimPop, cfg.channel, { resetManual: false })) {
                      st.toast('Derived generation gates (G0..Gn) from stimulated model.', 'success');
                    }
                  }}
                >
                  {genGates.length ? 'Re-derive from model' : 'Create generation gates'}
                </button>
              )}
              {controlSample && fit?.ok && stimSample && (
                <button
                  className="btn sm"
                  onClick={() => {
                    if (syncProlifGenerationGates(stimSample.id, effectiveStimPop, cfg.channel, { resetManual: true })) {
                      st.toast('Re-fitted generation boundaries from stimulated model.', 'success');
                    }
                  }}
                  title="Override boundaries using equal-density intersections of the stimulated Gaussian mixture"
                >
                  Re-fit from model
                </button>
              )}
              {genGates.length > 0 && (
                <button className="btn sm" onClick={() => toggleLockProlifGates(effectiveStimPop, cfg.channel)}>
                  {gatesLocked ? 'Unlock gates' : 'Lock gates'}
                </button>
              )}
            </div>
          </div>

          {/* Collapsible Advanced Options */}
          <details className="prolif-adv">
            <summary>Advanced (Floor, Bins, Bootstrap CI)</summary>
            <div className="prolif-adv-body">
              <div className="prolif-adv-group">
                <h4 className="prolif-adv-sub">Dynamic Range Floor (x_bg)</h4>
                <Field label="Floor mode">
                  <Seg
                    value={cfg.bgMode}
                    options={[
                      { value: 'none' as const, label: 'None' },
                      { value: 'control' as const, label: 'Unstained' },
                      { value: 'manual' as const, label: 'Manual' },
                    ]}
                    onChange={(v) => upCfg({ bgMode: v })}
                  />
                </Field>
                {cfg.bgMode === 'control' && (
                  <>
                    <Field label="Unstained">
                      <Sel
                        value={cfg.bgSampleId ?? ''}
                        ariaLabel="Unstained control sample"
                        options={optionalSampleOpts}
                        onChange={(v) => {
                          const bgPop = v
                            ? inferParentPopForSample(ws, v, cfg.channel, 'root', { discoverFromPlots: true })
                            : undefined;
                          upCfg({ bgSampleId: v || undefined, bgPopId: bgPop });
                        }}
                      />
                    </Field>
                    {cfg.bgSampleId && (
                      <Field label="Gate">
                        <Sel
                          value={cfg.bgPopId ?? 'root'}
                          ariaLabel="Unstained control gate"
                          options={bgPops}
                          onChange={(v) => upCfg({ bgPopId: v })}
                        />
                      </Field>
                    )}
                  </>
                )}
                {cfg.bgMode === 'manual' && (
                  <Field label="x_bg (log₁₀)">
                    <Num
                      value={cfg.bgManual ?? 2.0}
                      min={-2}
                      max={7}
                      step={0.1}
                      ariaLabel="Manual background floor in log10 units"
                      onChange={(v) => upCfg({ bgManual: v })}
                    />
                  </Field>
                )}
                {resolvedBgFloor !== null && (
                  <div className="prolif-ctrl-readout">
                    x_bg = {resolvedBgFloor.toFixed(3)} log₁₀ ({Math.pow(10, resolvedBgFloor).toFixed(0)} linear)
                  </div>
                )}
              </div>

              <div className="prolif-adv-group">
                <h4 className="prolif-adv-sub">Histogram Resolution</h4>
                <Field label="Grid bins">
                  <Sel
                    value={String(cfg.bins)}
                    ariaLabel="Histogram bins"
                    options={[
                      { value: '64', label: '64 bins' },
                      { value: '128', label: '128 bins' },
                      { value: '256', label: '256 bins (default)' },
                      { value: '512', label: '512 bins' },
                    ]}
                    onChange={(v) => upCfg({ bins: Number(v) })}
                  />
                </Field>
              </div>

              <div className="prolif-adv-group">
                <h4 className="prolif-adv-sub">Parametric Bootstrap 95% CI</h4>
                <p className="hint" style={{ margin: '0 0 6px' }}>
                  200 Poisson replicates in a background Web Worker.
                </p>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn sm" disabled={!fit?.ok || bootRunning} onClick={runBootstrap}>
                    {bootRunning ? 'Running 200 reps…' : 'Run Bootstrap CI'}
                  </button>
                  {bootRunning && (
                    <button className="btn sm" onClick={cancelBootstrap}>
                      Cancel
                    </button>
                  )}
                </div>
                {activeBootstrap && (
                  <div className="prolif-ctrl-readout">
                    95% CI ({activeBootstrap.successful}/{activeBootstrap.replicates} reps):
                    <br />
                    DI: [{fmtNum(activeBootstrap.divisionIndex.low, 2)}, {fmtNum(activeBootstrap.divisionIndex.high, 2)}]
                    <br />
                    %Div: [{fmtNum(activeBootstrap.percentDivided.low, 1)}%, {fmtNum(activeBootstrap.percentDivided.high, 1)}%]
                    <br />
                    PI: [{fmtNum(activeBootstrap.proliferationIndex.low, 2)}, {fmtNum(activeBootstrap.proliferationIndex.high, 2)}]
                  </div>
                )}
              </div>
            </div>
          </details>
        </div>

        {/* Right 2-step visualization & readout stage */}
        <div className="prolif-stage">
          {/* STEP 1 CARD: Unstimulated Control Model & Draggable G0 Gate */}
          <div className="prolif-canvas-card">
            <div className="prolif-canvas-head">
              <div className="prolif-head-left">
                <span className="prolif-step-tag">Step 1</span>
                <span>
                  {controlSample ? (
                    <>
                      <b>{controlSample.name}</b> · {ctrlPopLabel} · {chanLabel}
                    </>
                  ) : (
                    <b>Unstimulated Control (G0 Reference)</b>
                  )}
                </span>
              </div>
              {controlSample && controlPeakData && currentG0Linear && (
                <div className="prolif-head-right">
                  <span className={`prolif-canvas-meta${controlGuideLive?.lowCoverageWarning ? ' warn' : ''}`}>
                    G0 ≥ {fmtLinear(currentG0Linear)} · Control in G0: {controlGuideLive ? fmtPct(controlGuideLive.pctControlInG0, 1) : '–'}
                  </span>
                  <button
                    className="btn sm"
                    onClick={() => {
                      if (snapG0ToControlGuide(controlSample.id, effectiveControlPop, cfg.channel)) {
                        st.toast('Snapped G0 to μ₀ − 2.5σ₀ and updated stimulated generations.', 'success');
                      }
                    }}
                  >
                    Snap G0
                  </button>
                </div>
              )}
            </div>

            {controlSample && controlPeakData && currentG0Log10 !== null ? (
              <>
                <ControlG0Canvas
                  model={controlPeakData.model}
                  g0Log10={currentG0Log10}
                  pctInG0={controlGuideLive?.pctControlInG0 ?? NaN}
                  lowCoverage={!!controlGuideLive?.lowCoverageWarning}
                  xTitle={chanLabel ? `${chanLabel} (log10)` : 'Fluorescence (log10)'}
                  onDragG0={handleDragControlG0}
                  onResetG0={handleResetControlG0}
                />
                <div className="prolif-canvas-foot">
                  <span>
                    Drag the blue <b>G0</b> boundary to adjust the undivided threshold — stimulated generations (G0–G{cfg.generations - 1}) update live in 2-fold steps. Double-click to reset.
                  </span>
                </div>
              </>
            ) : (
              <div className="prolif-ctrl-empty">
                <span>
                  {controlSample
                    ? 'No positive events found in the selected control gate. Pick another gate or dye channel on the left.'
                    : 'Choose your unstimulated control tube in Step 1 (left) to fit the G0 peak and place an adjustable G0 gate.'}
                </span>
                {!controlSample && suggestedControl && (
                  <button className="btn sm primary" onClick={() => selectControlSample(suggestedControl.id)}>
                    Use "{suggestedControl.name}" as control
                  </button>
                )}
              </div>
            )}
          </div>

          {/* STEP 2 CARD: Stimulated Sample + Calculated Generations (G0..Gn) */}
          <div className="prolif-canvas-card">
            <div className="prolif-canvas-head">
              <div className="prolif-head-left">
                <span className="prolif-step-tag">Step 2</span>
                <span>
                  <b>{stimSample?.name ?? 'Stimulated sample'}</b> · {popLabel} · {chanLabel}
                </span>
              </div>
              {fit?.ok && (
                <span className="prolif-canvas-meta">
                  G = {fit.params.generations} · n = {fit.histogram.nModeled.toLocaleString('en-US')}
                  {fit.histogram.nExcludedNonPositive > 0 ? ` · ${fit.histogram.nExcludedNonPositive.toLocaleString('en-US')} ≤ 0 excl.` : ''}
                  {fit.histogram.nExcludedBelowBg > 0 ? ` · ${fit.histogram.nExcludedBelowBg.toLocaleString('en-US')} < x_bg excl.` : ''}
                </span>
              )}
            </div>

            {/* Quick stimulated tube switcher when multiple stimulated samples exist */}
            {stimSamples.length > 1 && (
              <div className="prolif-tube-bar" role="tablist" aria-label="Stimulated tubes">
                {stimSamples.map((s) => (
                  <button
                    key={s.id}
                    role="tab"
                    aria-selected={s.id === stimSample?.id}
                    className={`prolif-tube-btn${s.id === stimSample?.id ? ' on' : ''}`}
                    onClick={() => selectStimSample(s.id)}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}

            <div className="prolif-canvas-wrap" ref={canvasWrapRef}>
              <canvas ref={canvasRef} aria-label="Stimulated dye dilution fit, generation gates, and standardized Pearson residuals" />
            </div>
          </div>

          {/* Warnings / Reliability banner */}
          {fit && (fit.warnings.length > 0 || !fit.ok) && (
            <div className="prolif-warnings" role="status">
              {!fit.ok && fit.error && (
                <div className="prolif-warn-item unreliable">
                  <span className="prolif-warn-tag">FIT FAILED</span>
                  <span>{fit.error}</span>
                </div>
              )}
              {fit.warnings.map((w, idx) => (
                <div key={`${w.code}-${idx}`} className={`prolif-warn-item ${w.severity}`}>
                  <span className="prolif-warn-tag">
                    {w.severity === 'unreliable' ? 'UNRELIABLE' : w.severity === 'warning' ? 'WARNING' : 'INFO'}
                  </span>
                  <span>{w.message}</span>
                </div>
              ))}
            </div>
          )}

          {/* Roederer (2011) KPI strip */}
          {fit?.ok && activeIndices && (
            <>
              <div className="prolif-metrics">
                <div
                  className="prolif-kpi"
                  title={
                    (activeIndices.reasons.divisionIndex ?? 'Average number of divisions per original cell (Σ i·P_i / P_total)') +
                    (indicesSource === 'gates' ? ' [Computed from generation gate counts]' : ' [Computed from fitted Gaussian model areas]')
                  }
                >
                  <div className="prolif-kpi-lbl">
                    Division Index {indicesSource === 'gates' ? '(gates)' : ''}
                  </div>
                  <div className="prolif-kpi-val">{fmtNum(activeIndices.divisionIndex, 3)}</div>
                  <div className="prolif-kpi-sub">
                    {indicesSource === 'model' && activeBootstrap
                      ? `95% CI [${fmtNum(activeBootstrap.divisionIndex.low, 2)}, ${fmtNum(activeBootstrap.divisionIndex.high, 2)}]`
                      : activeIndices.reasons.divisionIndex ?? 'Σ i·P_i / P_tot'}
                  </div>
                </div>
                <div className="prolif-kpi" title={activeIndices.reasons.percentDivided ?? 'Percentage of original precursor cells that divided at least once'}>
                  <div className="prolif-kpi-lbl">% Divided</div>
                  <div className="prolif-kpi-val">{fmtPct(activeIndices.percentDivided, 1)}</div>
                  <div className="prolif-kpi-sub">
                    {indicesSource === 'model' && activeBootstrap
                      ? `95% CI [${fmtNum(activeBootstrap.percentDivided.low, 1)}%, ${fmtNum(activeBootstrap.percentDivided.high, 1)}%]`
                      : activeIndices.reasons.percentDivided ?? 'Precursors ≥ 1 div'}
                  </div>
                </div>
                <div className="prolif-kpi" title={activeIndices.reasons.proliferationIndex ?? 'Average number of divisions among responding cells (DI / (%Divided/100))'}>
                  <div className="prolif-kpi-lbl">Proliferation Index</div>
                  <div className="prolif-kpi-val">{fmtNum(activeIndices.proliferationIndex, 3)}</div>
                  <div className="prolif-kpi-sub">
                    {indicesSource === 'model' && activeBootstrap
                      ? `95% CI [${fmtNum(activeBootstrap.proliferationIndex.low, 2)}, ${fmtNum(activeBootstrap.proliferationIndex.high, 2)}]`
                      : activeIndices.reasons.proliferationIndex ?? 'Responding cells'}
                  </div>
                </div>
                <div className="prolif-kpi" title={activeIndices.reasons.expansionIndex ?? 'Fold expansion of the overall culture (N_total / P_total)'}>
                  <div className="prolif-kpi-lbl">Expansion Index</div>
                  <div className="prolif-kpi-val">{fmtNum(activeIndices.expansionIndex, 3)}</div>
                  <div className="prolif-kpi-sub">{activeIndices.reasons.expansionIndex ?? 'N_tot / P_tot'}</div>
                </div>
                <div className="prolif-kpi" title={activeIndices.reasons.replicationIndex ?? 'Fold expansion of the responding fraction (Σ_{i≥1} N_i / Σ_{i≥1} P_i)'}>
                  <div className="prolif-kpi-lbl">Replication Index</div>
                  <div className="prolif-kpi-val">{fmtNum(activeIndices.replicationIndex, 3)}</div>
                  <div className="prolif-kpi-sub">{activeIndices.reasons.replicationIndex ?? 'Responding fold'}</div>
                </div>
                <div className="prolif-kpi" title={activeIndices.reasons.percentDividing ?? 'Percentage of final events in generations i ≥ 1 (100 · Σ_{i≥1} N_i / N_total)'}>
                  <div className="prolif-kpi-lbl">% Dividing</div>
                  <div className="prolif-kpi-val">{fmtPct(activeIndices.percentDividing, 1)}</div>
                  <div className="prolif-kpi-sub">{activeIndices.reasons.percentDividing ?? 'Final events ≥ G1'}</div>
                </div>
              </div>

              {/* Fitted parameters & goodness-of-fit strip */}
              <div className="prolif-gof-bar">
                <span>
                  μ₀ = <strong>{fit.params.mu0.toFixed(3)}</strong>
                  {fit.params.gen0Locked ? ' (anchored)' : ''}
                </span>
                <span>
                  σ₀ = <strong>{fit.params.sigma0.toFixed(4)}</strong>
                </span>
                {fit.params.widthMode === 'growing' && (
                  <span>
                    s = <strong>{fit.params.s.toFixed(4)}</strong>
                  </span>
                )}
                <span>
                  R² = <strong>{fmtNum(fit.r2, 4)}</strong>
                </span>
                <span>
                  χ²_red = <strong>{fmtNum(fit.chi2Red, 2)}</strong>
                </span>
                <span>
                  BIC = <strong>{fmtNum(fit.bic, 1)}</strong> (k={fit.paramCount})
                </span>
                <span>
                  N_tot = <strong>{fmtCount(fit.indices.nTotal)}</strong> · P_tot = <strong>{fmtCount(fit.indices.pTotal)}</strong>
                </span>
                <span>
                  Status:{' '}
                  <strong className={fit.unreliable ? 'prolif-status-bad' : 'prolif-status-ok'}>
                    {fit.unreliable ? 'UNRELIABLE' : 'OK'}
                  </strong>
                </span>
              </div>
            </>
          )}

          {/* Bottom tabbed tables */}
          <div className="card">
            <div className="prolif-tabs-bar" role="tablist">
              <button
                role="tab"
                aria-selected={bottomTab === 'generations'}
                className={`prolif-tab${bottomTab === 'generations' ? ' on' : ''}`}
                onClick={() => setBottomTab('generations')}
              >
                Generations ({fit?.ok ? fit.params.generations : genGates.length})
              </button>
              <button
                role="tab"
                aria-selected={bottomTab === 'samples'}
                className={`prolif-tab${bottomTab === 'samples' ? ' on' : ''}`}
                onClick={() => setBottomTab('samples')}
              >
                Samples &amp; Groups ({loadedSamples.length})
              </button>
              {fit?.bicTable && fit.bicTable.length > 0 && (
                <button
                  role="tab"
                  aria-selected={bottomTab === 'bic'}
                  className={`prolif-tab${bottomTab === 'bic' ? ' on' : ''}`}
                  onClick={() => setBottomTab('bic')}
                >
                  Auto-G BIC ({fit.bicTable.length})
                </button>
              )}
            </div>

            <div className="card-body tbl-wrap">
              {bottomTab === 'generations' && (
                <table className="data prolif-table">
                  <thead>
                    <tr>
                      <th className="left">Gen i</th>
                      <th>Peak μ_i (log₁₀)</th>
                      <th>Width σ_i (log₁₀)</th>
                      <th>Model Area N_i</th>
                      <th>% of Total</th>
                      <th>Precursors P_i</th>
                      {genGates.length > 0 && (
                        <>
                          <th title="Hard-gated event count inside generation gate Gi">Gate Count</th>
                          <th title="Gate Count minus Model Area. Hard gating cannot separate overlapping Gaussian tails.">
                            Gate − Model
                          </th>
                          <th>Gate % Parent</th>
                          <th>Gate % Total</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {fit?.ok ? (
                      fit.indices.generations.map((row) => {
                        const hasGate = !!gateSummary && row.generation < gateSummary.counts.length;
                        const gCount = hasGate ? gateSummary!.counts[row.generation] : null;
                        const diff = gCount !== null ? gCount - row.count : null;
                        const pctParent = gCount !== null && parentCount > 0 ? (100 * gCount) / parentCount : NaN;
                        const pctTotal = gCount !== null && totalEventCount > 0 ? (100 * gCount) / totalEventCount : NaN;
                        return (
                          <tr key={row.generation}>
                            <td className="left">
                              <span
                                className="prolif-swatch"
                                style={{ background: GEN_PALETTE[row.generation % GEN_PALETTE.length] }}
                              />
                              G{row.generation}
                            </td>
                            <td>{row.mu.toFixed(3)}</td>
                            <td>{row.sigma.toFixed(4)}</td>
                            <td>{fmtCount(row.count)}</td>
                            <td>{fmtPct(row.percentOfTotal, 2)}</td>
                            <td>{row.precursors.toFixed(1)}</td>
                            {genGates.length > 0 && (
                              <>
                                <td>{gCount !== null ? fmtCount(gCount) : '–'}</td>
                                <td>{diff !== null ? `${diff >= 0 ? '+' : ''}${Math.round(diff)}` : '–'}</td>
                                <td>{gCount !== null ? fmtPct(pctParent, 2) : '–'}</td>
                                <td>{gCount !== null ? fmtPct(pctTotal, 2) : '–'}</td>
                              </>
                            )}
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td className="left" colSpan={genGates.length > 0 ? 10 : 6} style={{ color: 'var(--text-3)' }}>
                          No fit available for the selected stimulated sample and channel.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}

              {bottomTab === 'samples' && (
                <table className="data prolif-table">
                  <thead>
                    <tr>
                      <th className="left">Sample</th>
                      <th>DI</th>
                      <th>% Divided</th>
                      <th>PI</th>
                      <th>EI</th>
                      <th>RI</th>
                      <th>% Dividing</th>
                      <th>R²</th>
                      <th>χ²_red</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(sampleFits ?? []).map(({ sample, fit: f }) => {
                      const isCtrl = sample.id === cfg.controlSampleId;
                      const isBg = cfg.bgMode === 'control' && sample.id === cfg.bgSampleId;
                      return (
                        <tr
                          key={sample.id}
                          className={`clickable${sample.id === stimSample?.id ? ' active-row' : ''}`}
                          onClick={() => {
                            if (!isCtrl && !isBg) selectStimSample(sample.id);
                          }}
                          title={isCtrl ? 'Unstimulated control (Step 1)' : isBg ? 'Unstained floor control' : 'Click to inspect this stimulated tube'}
                        >
                          <td className="left">
                            {sample.name}
                            {isCtrl && <span className="prolif-role-note">Control (G0)</span>}
                            {isBg && <span className="prolif-role-note">Unstained</span>}
                          </td>
                          <td>{f?.ok ? fmtNum(f.indices.divisionIndex, 2) : '–'}</td>
                          <td>{f?.ok ? fmtPct(f.indices.percentDivided, 1) : '–'}</td>
                          <td>{f?.ok ? fmtNum(f.indices.proliferationIndex, 2) : '–'}</td>
                          <td>{f?.ok ? fmtNum(f.indices.expansionIndex, 2) : '–'}</td>
                          <td>{f?.ok ? fmtNum(f.indices.replicationIndex, 2) : '–'}</td>
                          <td>{f?.ok ? fmtPct(f.indices.percentDividing, 1) : '–'}</td>
                          <td>{f?.ok ? fmtNum(f.r2, 3) : '–'}</td>
                          <td>{f?.ok ? fmtNum(f.chi2Red, 2) : '–'}</td>
                          <td>
                            {!f?.ok ? (
                              <span className="prolif-status-bad">ERROR</span>
                            ) : f.unreliable ? (
                              <span className="prolif-status-bad">UNRELIABLE</span>
                            ) : (
                              <span className="prolif-status-ok">OK</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {ws.groups.map((g) => {
                      const members = (sampleFits ?? []).filter((r) => g.sampleIds.includes(r.sample.id) && r.fit?.ok);
                      if (!members.length) return null;
                      const di = meanSd(members.map((m) => m.fit!.indices.divisionIndex));
                      const pdiv = meanSd(members.map((m) => m.fit!.indices.percentDivided));
                      const pi = meanSd(members.map((m) => m.fit!.indices.proliferationIndex));
                      const ei = meanSd(members.map((m) => m.fit!.indices.expansionIndex));
                      const ri = meanSd(members.map((m) => m.fit!.indices.replicationIndex));
                      const pding = meanSd(members.map((m) => m.fit!.indices.percentDividing));
                      const fmtMs = (m: { mean: number; sd: number }, d = 2, pct = false) =>
                        Number.isFinite(m.mean) ? `${m.mean.toFixed(d)}${pct ? '%' : ''} ± ${m.sd.toFixed(d)}` : '–';
                      return (
                        <tr key={g.id} className="group-row">
                          <td className="left">Group: {g.name} (n={members.length})</td>
                          <td>{fmtMs(di, 2)}</td>
                          <td>{fmtMs(pdiv, 1, true)}</td>
                          <td>{fmtMs(pi, 2)}</td>
                          <td>{fmtMs(ei, 2)}</td>
                          <td>{fmtMs(ri, 2)}</td>
                          <td>{fmtMs(pding, 1, true)}</td>
                          <td>–</td>
                          <td>–</td>
                          <td>Mean ± SD</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {bottomTab === 'bic' && fit?.bicTable && (
                <table className="data prolif-table">
                  <thead>
                    <tr>
                      <th className="left">Generations G</th>
                      <th>Params k</th>
                      <th>Poisson NLL</th>
                      <th>BIC</th>
                      <th>χ²_red</th>
                      <th>R²</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fit.bicTable.map((row) => {
                      const selected = row.generations === fit.params.generations;
                      return (
                        <tr key={row.generations} className={selected ? 'prolif-selected-bic' : ''}>
                          <td className="left">
                            G = {row.generations} {selected ? '★ selected' : ''}
                          </td>
                          <td>{row.paramCount}</td>
                          <td>{row.nll.toFixed(2)}</td>
                          <td>{row.bic.toFixed(2)}</td>
                          <td>{fmtNum(row.chi2Red, 2)}</td>
                          <td>{fmtNum(row.r2, 4)}</td>
                          <td>
                            <span className={row.unreliable ? 'prolif-status-bad' : 'prolif-status-ok'}>
                              {row.unreliable ? 'UNRELIABLE' : 'OK'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
