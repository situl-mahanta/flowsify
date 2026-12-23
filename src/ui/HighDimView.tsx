// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — High-Dimensional / Multiparameter Analysis View (Phase 1: DownSample, Concatenate, PCA).
import { useEffect, useMemo, useRef, useState } from 'react';
import type { HighDimDerived } from '../core/derived';
import { derivedSummary } from '../core/derived';
import { engine } from '../core/engine';
import { channelDisplayName, type Workspace } from '../core/model';
import { applies } from '../core/scope';
import { featureCountWarning, looksLikeCytof, selectDefaultFeatures } from '../highdim/prep';
import { buildProvenanceJson, formatMethodsText, formatWorkspaceMethodsReport } from '../highdim/provenance';
import { safeName, saveFile } from '../io/files';
import {
  checkMemoryBudget,
  DEFAULT_MEMORY_BUDGET_BYTES,
  type ClusterTableRow,
  type DistanceMetric,
  type FlowSomSummary,
  type KMeansSummary,
  type PcaSummary,
  type PhenoGraphSummary,
  type ProgressUpdate,
  type ScalingMode,
  type TransformSpec,
  type TsneSummary,
  type UmapSummary,
} from '../highdim/types';
import { TSNE_QUANTITATIVE_DISCLAIMER } from '../highdim/tsne';
import { removeDerived } from '../state/derivedOps';
import {
  addHighDimPlotToSheet,
  createConcatenatedSample,
  createGateForCategory,
  createGateFromCluster,
  extendClusteringToAllEvents,
  inferEmbeddingToAllEvents,
  pushHighDimBackToSources,
  runHighDimAnalysis,
} from '../state/highdimOps';
import { useStore } from '../state/store';
import {
  CLUSTER_PALETTE,
  ClusterAbundancePanel,
  ClusterHeatmapCanvas,
  DerivedScatterExplorer,
  InteractiveFlowSomMst,
  Scatter3dCanvas,
} from './highdimViz';
import { Icon } from './icons';
import { Check, Field, Num, Sel } from './widgets';
import './highdim.css';

export type HighDimMode =
  | 'downsample'
  | 'concat'
  | 'pca'
  | 'umap'
  | 'tsne'
  | 'flowsom'
  | 'phenograph'
  | 'kmeans'
  | 'explore';

function popOptions(ws: Workspace, sampleId: string | null): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [{ value: 'root', label: 'All Events' }];
  const walk = (parent: string | null, depth: number) => {
    for (const p of ws.populations.filter((x) => x.parentId === parent)) {
      if (!sampleId || applies(ws, sampleId, p.id)) {
        out.push({ value: p.id, label: `${'\u2003'.repeat(depth)}${p.name}` });
      }
      walk(p.id, depth + 1);
    }
  };
  walk(null, 1);
  return out;
}

/** Canvas Scree Plot: bars for % variance explained + polyline for cumulative % variance. */
function PcaScreeCanvas({ summary }: { summary: PcaSummary }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';
    const accent = style.getPropertyValue('--accent').trim() || '#2563eb';

    ctx.clearRect(0, 0, w, h);
    const padL = 42;
    const padR = 38;
    const padT = 18;
    const padB = 34;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    const k = Math.min(summary.variancePct.length, 15);
    if (k === 0) return;

    // Grid lines
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const pct of [0, 25, 50, 75, 100]) {
      const y = padT + ph * (1 - pct / 100);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(`${pct}%`, padL - 5, y);
    }

    // Bars for individual variance %
    const slot = pw / k;
    const barW = Math.max(4, Math.min(28, slot * 0.62));
    for (let i = 0; i < k; i++) {
      const pct = summary.variancePct[i];
      const bh = (Math.min(100, Math.max(0, pct)) / 100) * ph;
      const cx = padL + (i + 0.5) * slot;
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.78;
      ctx.fillRect(cx - barW / 2, padT + ph - bh, barW, bh);
      ctx.globalAlpha = 1;
      ctx.fillStyle = fg;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`PC${i + 1}`, cx, padT + ph + 6);
    }

    // Cumulative variance polyline
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let i = 0; i < k; i++) {
      const cx = padL + (i + 0.5) * slot;
      const cy = padT + ph * (1 - Math.min(100, summary.cumulativePct[i]) / 100);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    ctx.fillStyle = '#dc2626';
    for (let i = 0; i < k; i++) {
      const cx = padL + (i + 0.5) * slot;
      const cy = padT + ph * (1 - Math.min(100, summary.cumulativePct[i]) / 100);
      ctx.beginPath();
      ctx.arc(cx, cy, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }

    // Legend
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = accent;
    ctx.fillRect(padL + 6, 4, 8, 8);
    ctx.fillStyle = fg;
    ctx.fillText('Var %', padL + 17, 3);
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(padL + 58, 7, 10, 2);
    ctx.fillStyle = fg;
    ctx.fillText('Cumulative %', padL + 72, 3);
  }, [summary]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label="PCA Scree Plot" />
    </div>
  );
}

/** Canvas Biplot: subsampled PC1 vs PC2 event scatter with top loading vectors overlaid. */
function PcaBiplotCanvas({
  summary,
  pc1,
  pc2,
}: {
  summary: PcaSummary;
  pc1: Float32Array | null;
  pc2: Float32Array | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';
    const accent = style.getPropertyValue('--accent').trim() || '#2563eb';

    ctx.clearRect(0, 0, w, h);
    const padL = 42;
    const padR = 16;
    const padT = 18;
    const padB = 34;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    // Frame + origin axes
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, pw, ph);

    let maxAbsX = 1;
    let maxAbsY = 1;
    const n = pc1 && pc2 ? Math.min(pc1.length, pc2.length) : 0;
    const step = Math.max(1, Math.floor(n / 6000));
    if (pc1 && pc2 && n > 0) {
      maxAbsX = 1e-6;
      maxAbsY = 1e-6;
      for (let i = 0; i < n; i += step) {
        const x = pc1[i];
        const y = pc2[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (Math.abs(x) > maxAbsX) maxAbsX = Math.abs(x);
        if (Math.abs(y) > maxAbsY) maxAbsY = Math.abs(y);
      }
      maxAbsX *= 1.08;
      maxAbsY *= 1.08;
    }

    const sx = (v: number) => padL + ((v + maxAbsX) / (2 * maxAbsX)) * pw;
    const sy = (v: number) => padT + (1 - (v + maxAbsY) / (2 * maxAbsY)) * ph;

    // Zero crosshairs
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = line;
    ctx.beginPath();
    ctx.moveTo(sx(0), padT);
    ctx.lineTo(sx(0), padT + ph);
    ctx.moveTo(padL, sy(0));
    ctx.lineTo(padL + pw, sy(0));
    ctx.stroke();
    ctx.restore();

    // Subsampled scatter points
    if (pc1 && pc2 && n > 0) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.28;
      for (let i = 0; i < n; i += step) {
        const x = pc1[i];
        const y = pc2[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        ctx.fillRect(sx(x) - 1, sy(y) - 1, 2, 2);
      }
      ctx.globalAlpha = 1;
    }

    // Loading vectors (top 10 by 2D magnitude)
    const vecs = summary.channels
      .map((ch, idx) => {
        const lx = summary.loadings[idx]?.[0] ?? 0;
        const ly = summary.loadings[idx]?.[1] ?? 0;
        return { ch, lx, ly, mag: Math.hypot(lx, ly) };
      })
      .sort((a, b) => b.mag - a.mag)
      .slice(0, 10);

    const maxMag = Math.max(1e-6, ...vecs.map((v) => v.mag));
    const ox = sx(0);
    const oy = sy(0);
    const rx = pw * 0.42;
    const ry = ph * 0.42;

    ctx.strokeStyle = '#dc2626';
    ctx.fillStyle = '#dc2626';
    ctx.lineWidth = 1.4;
    ctx.font = '10px system-ui, sans-serif';
    for (const v of vecs) {
      const tx = ox + (v.lx / maxMag) * rx;
      const ty = oy - (v.ly / maxMag) * ry;
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(tx, ty, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = tx >= ox ? 'left' : 'right';
      ctx.textBaseline = ty <= oy ? 'bottom' : 'top';
      ctx.fillText(v.ch, tx + (tx >= ox ? 4 : -4), ty + (ty <= oy ? -2 : 2));
      ctx.fillStyle = '#dc2626';
    }

    // Axis titles
    ctx.fillStyle = muted;
    ctx.font = '10.5px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const v1 = (summary.variancePct[0] ?? 0).toFixed(1);
    const v2 = (summary.variancePct[1] ?? 0).toFixed(1);
    ctx.fillText(`PC1 (${v1}%)`, padL + pw / 2, padT + ph + 10);

    ctx.save();
    ctx.translate(12, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`PC2 (${v2}%)`, 0, 0);
    ctx.restore();
  }, [summary, pc1, pc2]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label="PCA Biplot" />
    </div>
  );
}

/** 2D Embedding Scatter Canvas (used for live worker preview and completed UMAP / t-SNE embeddings). */
function EmbeddingScatterCanvas({
  xLabel,
  yLabel,
  preview2d,
  xCol,
  yCol,
  inferredCol,
}: {
  xLabel: string;
  yLabel: string;
  preview2d?: Float32Array | null;
  xCol?: Float32Array | null;
  yCol?: Float32Array | null;
  inferredCol?: Float32Array | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';
    const accent = style.getPropertyValue('--accent').trim() || '#2563eb';

    ctx.clearRect(0, 0, w, h);
    const padL = 36;
    const padR = 14;
    const padT = 18;
    const padB = 30;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, pw, ph);

    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;

    if (preview2d && preview2d.length >= 2) {
      const m = preview2d.length >> 1;
      for (let i = 0; i < m; i++) {
        const x = preview2d[i * 2];
        const y = preview2d[i * 2 + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX) && Number.isFinite(minY)) {
        const spanX = Math.max(1e-6, maxX - minX);
        const spanY = Math.max(1e-6, maxY - minY);
        const sx = (v: number) => padL + 6 + ((v - minX) / spanX) * (pw - 12);
        const sy = (v: number) => padT + 6 + (1 - (v - minY) / spanY) * (ph - 12);
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.55;
        for (let i = 0; i < m; i++) {
          const x = preview2d[i * 2];
          const y = preview2d[i * 2 + 1];
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          ctx.fillRect(sx(x) - 1, sy(y) - 1, 2, 2);
        }
        ctx.globalAlpha = 1;
      }
    } else if (xCol && yCol) {
      const n = Math.min(xCol.length, yCol.length);
      const step = Math.max(1, Math.floor(n / 12000));
      for (let i = 0; i < n; i += step) {
        const x = xCol[i];
        const y = yCol[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX) && Number.isFinite(minY)) {
        const spanX = Math.max(1e-6, maxX - minX);
        const spanY = Math.max(1e-6, maxY - minY);
        const sx = (v: number) => padL + 6 + ((v - minX) / spanX) * (pw - 12);
        const sy = (v: number) => padT + 6 + (1 - (v - minY) / spanY) * (ph - 12);

        let hasInferred = false;
        ctx.globalAlpha = 0.42;
        for (let i = 0; i < n; i += step) {
          const x = xCol[i];
          const y = yCol[i];
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          const isInf = inferredCol ? inferredCol[i] >= 0.5 : false;
          if (isInf) hasInferred = true;
          ctx.fillStyle = isInf ? '#d97706' : accent;
          ctx.fillRect(sx(x) - 1, sy(y) - 1, 2, 2);
        }
        ctx.globalAlpha = 1;

        if (hasInferred) {
          ctx.font = '10px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillStyle = accent;
          ctx.fillRect(padL + 6, 4, 8, 8);
          ctx.fillStyle = fg;
          ctx.fillText('Computed', padL + 17, 3);
          ctx.fillStyle = '#d97706';
          ctx.fillRect(padL + 74, 4, 8, 8);
          ctx.fillStyle = fg;
          ctx.fillText('Inferred (k=5 NN)', padL + 85, 3);
        }
      }
    }

    ctx.fillStyle = muted;
    ctx.font = '10.5px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(xLabel, padL + pw / 2, padT + ph + 8);
    ctx.save();
    ctx.translate(10, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();
  }, [xLabel, yLabel, preview2d, xCol, yCol, inferredCol]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label={`${xLabel} vs ${yLabel} scatter`} />
    </div>
  );
}

/** Live or completed t-SNE KL(P||Q) convergence curve canvas. */
function TsneKlCurveCanvas({
  points,
  earlyExagIters,
}: {
  points: { iter: number; kl: number }[];
  earlyExagIters?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(180, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';
    const accent = style.getPropertyValue('--accent').trim() || '#2563eb';

    ctx.clearRect(0, 0, w, h);
    const padL = 44;
    const padR = 16;
    const padT = 18;
    const padB = 32;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, pw, ph);

    if (points.length === 0) {
      ctx.fillStyle = muted;
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Waiting for KL iterations…', padL + pw / 2, padT + ph / 2);
      return;
    }

    const maxIter = Math.max(10, ...points.map((p) => p.iter));
    let minKl = Infinity;
    let maxKl = -Infinity;
    for (const pt of points) {
      if (pt.kl < minKl) minKl = pt.kl;
      if (pt.kl > maxKl) maxKl = pt.kl;
    }
    const klSpan = Math.max(1e-4, maxKl - minKl);
    minKl = Math.max(0, minKl - klSpan * 0.08);
    maxKl = maxKl + klSpan * 0.08;

    const sx = (it: number) => padL + (it / maxIter) * pw;
    const sy = (kl: number) => padT + (1 - (kl - minKl) / Math.max(1e-6, maxKl - minKl)) * ph;

    // Horizontal ticks
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let t = 0; t <= 4; t++) {
      const val = minKl + ((maxKl - minKl) * t) / 4;
      const y = sy(val);
      ctx.strokeStyle = line;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(val.toFixed(2), padL - 5, y);
    }

    // Early exaggeration vertical marker
    if (earlyExagIters && earlyExagIters > 0 && earlyExagIters < maxIter) {
      const exX = sx(earlyExagIters);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = '#d97706';
      ctx.beginPath();
      ctx.moveTo(exX, padT);
      ctx.lineTo(exX, padT + ph);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = '#d97706';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('End exag', Math.min(padL + pw - 48, exX + 3), padT + 3);
    }

    // KL curve
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    points.forEach((pt, idx) => {
      const x = sx(pt.iter);
      const y = sy(pt.kl);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Latest point highlight
    const last = points[points.length - 1];
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(sx(last.iter), sy(last.kl), 3, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = fg;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(`KL = ${last.kl.toFixed(4)} @ iter ${last.iter}`, padL + pw - 4, 4);

    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`Iteration (0 – ${maxIter})`, padL + pw / 2, padT + ph + 8);
  }, [points, earlyExagIters]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label="t-SNE KL divergence curve" />
    </div>
  );
}

/** Shared cluster abundance & median marker expression table with one-click Gate creation. */
function ClusterSummaryTable({
  ws,
  defId,
  channels,
  rows,
  onCreateGate,
}: {
  ws: Workspace;
  defId: string;
  channels: string[];
  rows: ClusterTableRow[];
  onCreateGate: (defId: string, clusterId: number, label: string) => void;
}) {
  return (
    <div className="hd-table-wrap">
      <table className="hd-table">
        <thead>
          <tr>
            <th>Cluster</th>
            <th>Events</th>
            <th>%</th>
            <th>Gate</th>
            {channels.map((ch) => (
              <th key={ch} title={channelDisplayName(ws, ch, 'both')}>
                {ch}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const swatch = CLUSTER_PALETTE[(r.id - 1) % CLUSTER_PALETTE.length];
            return (
              <tr key={r.id}>
                <td>
                  <span
                    style={{
                      display: 'inline-block',
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      background: swatch,
                      marginRight: 6,
                      verticalAlign: 'middle',
                    }}
                  />
                  {r.label}
                </td>
                <td>{r.count.toLocaleString('en-US')}</td>
                <td>{r.pct.toFixed(2)}%</td>
                <td>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => onCreateGate(defId, r.id, r.label)}
                  >
                    + Gate
                  </button>
                </td>
                {channels.map((_, idx) => (
                  <td key={idx}>{(r.medians[idx] ?? 0).toFixed(2)}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function HighDimView() {
  const ws = useStore((s) => s.ws);
  const ui = useStore((s) => s.ui);
  const st = useStore.getState();

  const loadedSamples = useMemo(
    () => ws.samples.filter((s) => engine.has(s.id)),
    [ws.samples, ui.dataVersion],
  );

  const [mode, setMode] = useState<HighDimMode>('pca');
  const [sampleId, setSampleId] = useState<string>(() => ui.activeSampleId ?? loadedSamples[0]?.id ?? '');
  const [popId, setPopId] = useState<string>('root');

  // Keep sampleId synced to valid loaded sample
  useEffect(() => {
    if (!sampleId || !loadedSamples.some((s) => s.id === sampleId)) {
      const next = (ui.activeSampleId && loadedSamples.some((s) => s.id === ui.activeSampleId) ? ui.activeSampleId : loadedSamples[0]?.id) ?? '';
      setSampleId(next);
    }
  }, [loadedSamples, sampleId, ui.activeSampleId]);

  const activeSample = useMemo(
    () => loadedSamples.find((s) => s.id === sampleId) ?? null,
    [loadedSamples, sampleId],
  );

  // Available channels on active sample (measured + derived, excluding scatter/time/derived by default)
  const sampleChannels = useMemo(() => {
    if (!activeSample) return [];
    const base = activeSample.channels.map((c) => c.name);
    const derived = (ws.derived ?? [])
      .filter((d) => !d.samples || d.samples.includes(activeSample.id))
      .flatMap((d) => d.outputs.map((o) => o.name));
    return [...new Set([...base, ...derived])];
  }, [activeSample, ws.derived]);

  const [selectedFeatures, setSelectedFeatures] = useState<string[]>([]);
  const lastDefaultSampleRef = useRef<string>('');

  // Auto-select default fluorescence channels when switching samples
  useEffect(() => {
    if (!activeSample) return;
    if (lastDefaultSampleRef.current !== activeSample.id || selectedFeatures.length === 0) {
      lastDefaultSampleRef.current = activeSample.id;
      const defaults = selectDefaultFeatures(ws, [activeSample.id]);
      setSelectedFeatures(defaults.length ? defaults : activeSample.channels.map((c) => c.name));
    }
  }, [ws, activeSample]);

  const activeFeatures = useMemo(
    () => selectedFeatures.filter((ch) => sampleChannels.includes(ch)),
    [selectedFeatures, sampleChannels],
  );

  // Shared transform / scaling / metric / seed controls
  const [transformKind, setTransformKind] = useState<'arcsinh' | 'logicle' | 'none'>('arcsinh');
  const [defaultCofactor, setDefaultCofactor] = useState<number>(() =>
    activeSample && looksLikeCytof(ws, [activeSample.id]) ? 5 : 150,
  );
  const [perChannelCofactors, setPerChannelCofactors] = useState<Record<string, number>>({});
  const [scaling, setScaling] = useState<ScalingMode>('zscore');
  const [metric, setMetric] = useState<DistanceMetric>('euclidean');
  const [seed, setSeed] = useState<number>(42);

  // Algorithm-specific parameters
  // PCA
  const [nComponents, setNComponents] = useState<number>(5);
  // DownSample
  const [dsMode, setDsMode] = useState<'random' | 'density' | 'stratified'>('random');
  const [dsTarget, setDsTarget] = useState<number>(10000);
  const [dsK, setDsK] = useState<number>(10);
  const [dsCreateGate, setDsCreateGate] = useState<boolean>(true);
  // Concatenate
  const [concatSampleIds, setConcatSampleIds] = useState<string[]>([]);
  const [concatUseEqualN, setConcatUseEqualN] = useState<boolean>(false);
  const [concatEqualN, setConcatEqualN] = useState<number>(10000);
  const [concatName, setConcatName] = useState<string>('');
  // UMAP
  const [umapDims, setUmapDims] = useState<2 | 3>(2);
  const [umapNeighbors, setUmapNeighbors] = useState<number>(15);
  const [umapMinDist, setUmapMinDist] = useState<number>(0.1);
  const [umapSpread, setUmapSpread] = useState<number>(1.0);
  const [umapAutoEpochs, setUmapAutoEpochs] = useState<boolean>(true);
  const [umapEpochs, setUmapEpochs] = useState<number>(300);
  const [umapNegRate, setUmapNegRate] = useState<number>(5);
  const [umapLr, setUmapLr] = useState<number>(1.0);
  const [umapInit, setUmapInit] = useState<'spectral' | 'pca' | 'random'>('spectral');
  const [umapMaxEvents, setUmapMaxEvents] = useState<number>(100000);
  const [umapInfer, setUmapInfer] = useState<boolean>(true);
  // t-SNE
  const [tsneDims, setTsneDims] = useState<2 | 3>(2);
  const [tsnePerp, setTsnePerp] = useState<number>(30);
  const [tsneIters, setTsneIters] = useState<number>(750);
  const [tsneAutoLr, setTsneAutoLr] = useState<boolean>(true);
  const [tsneLr, setTsneLr] = useState<number>(200);
  const [tsneExag, setTsneExag] = useState<number>(12);
  const [tsneExagIters, setTsneExagIters] = useState<number>(250);
  const [tsneTheta, setTsneTheta] = useState<number>(0.5);
  const [tsneInit, setTsneInit] = useState<'pca' | 'random'>('pca');
  const [tsneMaxEvents, setTsneMaxEvents] = useState<number>(100000);
  const [tsneInfer, setTsneInfer] = useState<boolean>(true);
  // FlowSOM
  const [somGridX, setSomGridX] = useState<number>(10);
  const [somGridY, setSomGridY] = useState<number>(10);
  const [somRlen, setSomRlen] = useState<number>(10);
  const [somMeta, setSomMeta] = useState<number>(10);
  const [somConsensusRuns, setSomConsensusRuns] = useState<number>(20);
  // PhenoGraph
  const [pgK, setPgK] = useState<number>(30);
  const [pgResolution, setPgResolution] = useState<number>(1.0);
  const [pgMaxEvents, setPgMaxEvents] = useState<number>(100000);
  const [pgInfer, setPgInfer] = useState<boolean>(true);
  // k-means
  const [kmK, setKmK] = useState<number>(10);
  const [kmNInit, setKmNInit] = useState<number>(10);
  const [kmMaxIter, setKmMaxIter] = useState<number>(100);

  useEffect(() => {
    if (concatSampleIds.length === 0 && loadedSamples.length >= 2) {
      setConcatSampleIds(loadedSamples.map((s) => s.id));
    }
  }, [loadedSamples]);

  // Execution state (including live preview & KL curve)
  const [running, setRunning] = useState(false);
  const [runningMode, setRunningMode] = useState<HighDimMode | null>(null);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [livePreview, setLivePreview] = useState<Float32Array | null>(null);
  const [liveKlCurve, setLiveKlCurve] = useState<{ iter: number; kl: number }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pendingMemBypass, setPendingMemBypass] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Computed High-Dim runs in workspace
  const highDimRuns = useMemo(
    () => (ws.derived ?? []).filter((d): d is HighDimDerived => d.kind === 'highdim'),
    [ws.derived],
  );
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const selectedRun = useMemo(
    () => highDimRuns.find((r) => r.id === selectedRunId) ?? highDimRuns[highDimRuns.length - 1] ?? null,
    [highDimRuns, selectedRunId],
  );

  // Live event count & memory check
  const activeEventCount = useMemo(() => {
    if (!activeSample) return 0;
    return engine.count(ws, activeSample.id, popId);
  }, [ws, activeSample, popId, ui.dataVersion]);

  const featWarning = useMemo(
    () =>
      mode === 'pca' ||
      mode === 'umap' ||
      mode === 'tsne' ||
      mode === 'flowsom' ||
      mode === 'phenograph' ||
      mode === 'kmeans' ||
      (mode === 'downsample' && dsMode === 'density')
        ? featureCountWarning(activeFeatures.length)
        : null,
    [mode, dsMode, activeFeatures.length],
  );

  const memCheck = useMemo(
    () => checkMemoryBudget(activeEventCount, Math.max(1, activeFeatures.length), DEFAULT_MEMORY_BUDGET_BYTES),
    [activeEventCount, activeFeatures.length],
  );

  const buildTransformSpec = (): TransformSpec => {
    if (transformKind === 'arcsinh') {
      const overrides: Record<string, number> = {};
      for (const [k, v] of Object.entries(perChannelCofactors)) {
        if (Number.isFinite(v) && v > 0 && v !== defaultCofactor) overrides[k] = v;
      }
      return {
        kind: 'arcsinh',
        defaultCofactor: Math.max(1e-6, defaultCofactor),
        ...(Object.keys(overrides).length ? { cofactors: overrides } : {}),
      };
    }
    if (transformKind === 'logicle') return { kind: 'logicle', scales: {} };
    return { kind: 'none' };
  };

  const handleRun = async (bypassMemoryGuard = false) => {
    if (!activeSample) return;
    setError(null);
    setPendingMemBypass(null);

    if (!bypassMemoryGuard && !memCheck.ok) {
      setPendingMemBypass(memCheck.message);
      return;
    }

    const features =
      mode === 'downsample' && dsMode !== 'density'
        ? activeFeatures.length
          ? activeFeatures
          : sampleChannels.slice(0, 1)
        : activeFeatures;

    if (!features.length) {
      setError('Select at least one feature channel.');
      return;
    }

    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setRunningMode(mode);
    setLivePreview(null);
    setLiveKlCurve([]);
    setProgress({ pct: 0, stage: 'Starting worker...' });

    try {
      let algorithmId = 'downsample';
      let params: Record<string, unknown> = {};
      let runScaling: ScalingMode = 'none';

      if (mode === 'pca') {
        algorithmId = 'pca';
        runScaling = scaling;
        params = { nComponents: Math.max(1, Math.min(nComponents, features.length)), prefix: 'PC', seed };
      } else if (mode === 'umap') {
        algorithmId = 'umap';
        runScaling = scaling;
        params = {
          nNeighbors: Math.max(2, Math.round(umapNeighbors)),
          minDist: umapMinDist,
          spread: umapSpread,
          epochs: umapAutoEpochs ? 'auto' : Math.max(20, Math.round(umapEpochs)),
          negativeSampleRate: Math.max(1, Math.round(umapNegRate)),
          learningRate: umapLr,
          dims: umapDims,
          init: umapInit,
          maxEvents: Math.max(100, Math.round(umapMaxEvents)),
          inferUnembedded: umapInfer,
          prefix: 'UMAP',
          seed,
        };
      } else if (mode === 'tsne') {
        algorithmId = 'tsne';
        runScaling = scaling;
        params = {
          perplexity: tsnePerp,
          iterations: Math.max(50, Math.round(tsneIters)),
          learningRate: tsneAutoLr ? 'auto' : Math.max(1, tsneLr),
          earlyExaggeration: tsneExag,
          earlyExagIters: Math.max(0, Math.round(tsneExagIters)),
          dims: tsneDims,
          init: tsneInit,
          theta: tsneTheta,
          maxEvents: Math.max(100, Math.round(tsneMaxEvents)),
          inferUnembedded: tsneInfer,
          prefix: 'tSNE',
          seed,
        };
      } else if (mode === 'flowsom') {
        algorithmId = 'flowsom';
        runScaling = scaling;
        params = {
          gridX: Math.max(2, Math.round(somGridX)),
          gridY: Math.max(2, Math.round(somGridY)),
          rlen: Math.max(1, Math.round(somRlen)),
          nMetaclusters: Math.max(2, Math.round(somMeta)),
          consensusRuns: Math.max(1, Math.round(somConsensusRuns)),
          prefix: 'FlowSOM',
          seed,
        };
      } else if (mode === 'phenograph') {
        algorithmId = 'phenograph';
        runScaling = scaling;
        params = {
          k: Math.max(3, Math.round(pgK)),
          resolution: pgResolution,
          maxEvents: Math.max(100, Math.round(pgMaxEvents)),
          inferUnclustered: pgInfer,
          channelName: 'PhenoGraph_cluster',
          seed,
        };
      } else if (mode === 'kmeans') {
        algorithmId = 'kmeans';
        runScaling = scaling;
        params = {
          k: Math.max(2, Math.round(kmK)),
          nInit: Math.max(1, Math.round(kmNInit)),
          maxIter: Math.max(5, Math.round(kmMaxIter)),
          channelName: 'kmeans_cluster',
          seed,
        };
      } else {
        algorithmId = 'downsample';
        runScaling = 'none';
        params = {
          mode: dsMode,
          targetCount: Math.max(1, Math.round(dsTarget)),
          k: Math.max(2, Math.round(dsK)),
          channelName: 'downsample_flag',
          seed,
        };
      }

      const outcome = await runHighDimAnalysis({
        algorithmId,
        sampleId: activeSample.id,
        popId,
        features,
        transform: buildTransformSpec(),
        scaling: runScaling,
        metric,
        params,
        createDownsampleGate: dsCreateGate,
        bypassMemoryGuard,
        progress: (u) => {
          setProgress(u);
          if (u.preview2d) setLivePreview(u.preview2d);
          if (u.iteration !== undefined && u.kl !== undefined && Number.isFinite(u.kl)) {
            const it = u.iteration;
            const klVal = u.kl;
            setLiveKlCurve((prev) =>
              prev.length && prev[prev.length - 1].iter === it ? prev : [...prev, { iter: it, kl: klVal }],
            );
          }
        },
        signal: ac.signal,
      });
      setSelectedRunId(outcome.def.id);
      const chNames = outcome.def.outputs.map((o) => o.name).join(', ');
      st.toast(
        mode === 'downsample'
          ? `DownSample complete: kept ${outcome.result.summary?.kind === 'downsample' ? outcome.result.summary.keptEvents.toLocaleString('en-US') : ''} events${outcome.createdPopId ? ' and created gate' : ''}.`
          : `${outcome.def.provenance.algorithmName} complete: added ${chNames} as derived channels.`,
        'success',
      );
    } catch (e) {
      const err = e as Error;
      if (err?.name === 'AbortError') {
        st.toast('High-dimensional analysis cancelled.', 'info');
      } else {
        setError(err?.message ?? String(e));
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      setRunningMode(null);
      setProgress(null);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleConcatenate = () => {
    setError(null);
    const chosen = concatSampleIds.filter((id) => engine.has(id));
    if (chosen.length < 2) {
      setError('Select at least 2 loaded samples to concatenate.');
      return;
    }
    try {
      const out = createConcatenatedSample({
        sampleIds: chosen,
        popId,
        equalN: concatUseEqualN ? Math.max(1, Math.round(concatEqualN)) : undefined,
        seed,
        name: concatName.trim() || undefined,
      });
      setSampleId(out.sampleId);
      const warnSuffix = out.warnings.length ? ` (${out.warnings.length} warning${out.warnings.length > 1 ? 's' : ''})` : '';
      st.toast(
        `Created concatenated sample with ${out.summary.totalEvents.toLocaleString('en-US')} events across ${out.summary.sourceSampleIds.length} samples${warnSuffix}.`,
        out.warnings.length ? 'info' : 'success',
        { duration: 8000 },
      );
      if (out.warnings.length) setError(out.warnings.join(' '));
    } catch (e) {
      setError((e as Error)?.message ?? String(e));
    }
  };

  const handlePushBack = (def: HighDimDerived) => {
    try {
      const res = pushHighDimBackToSources(def.id);
      st.toast(
        `Pushed ${def.outputs.map((o) => o.name).join(', ')} back to ${res.pushedSamples} source sample${res.pushedSamples === 1 ? '' : 's'}${res.skippedSamples ? ` (${res.skippedSamples} unloaded skipped)` : ''}.`,
        'success',
      );
    } catch (e) {
      st.toast((e as Error)?.message ?? String(e), 'error');
    }
  };

  const handleCopyMethods = async (def: HighDimDerived) => {
    const txt = formatMethodsText(def.provenance, def.summary);
    try {
      await navigator.clipboard.writeText(txt);
      st.toast('Methods text copied to clipboard.', 'success');
    } catch {
      st.toast('Clipboard unavailable; select and copy the methods paragraph below.', 'info');
    }
  };

  const handleExportAllMethods = async () => {
    const report = formatWorkspaceMethodsReport(ws);
    await saveFile(`${safeName(ws.name)}_highdim_methods.txt`, report);
  };

  const handleExportProvenanceJson = async () => {
    const json = buildProvenanceJson(ws);
    await saveFile(`${safeName(ws.name)}_highdim_provenance.json`, json);
  };

  const handleInferRemaining = (def: HighDimDerived) => {
    try {
      const isCluster =
        def.summary?.kind === 'flowsom' || def.summary?.kind === 'phenograph' || def.summary?.kind === 'kmeans';
      const res = isCluster ? extendClusteringToAllEvents(def.id) : inferEmbeddingToAllEvents(def.id, 5);
      if (res.nInferred === 0) {
        st.toast('All events in this sample already have computed values.', 'info');
      } else {
        st.toast(
          `Assigned ${res.nInferred.toLocaleString('en-US')} remaining events (flagged in *_inferred).`,
          'success',
        );
      }
    } catch (e) {
      st.toast((e as Error)?.message ?? String(e), 'error');
    }
  };

  const handleCreateClusterGate = (defId: string, clusterId: number, label: string, channelOverride?: string) => {
    try {
      createGateFromCluster(defId, clusterId, label, channelOverride);
      st.toast(`Created population gate "${label}".`, 'success');
    } catch (e) {
      st.toast((e as Error)?.message ?? String(e), 'error');
    }
  };

  const handleCreateCategoryGate = (channelName: string, value: number, label: string) => {
    if (!activeSample) return;
    try {
      createGateForCategory(activeSample.id, channelName, value, label, popId);
      st.toast(`Created population gate "${label}".`, 'success');
    } catch (e) {
      st.toast((e as Error)?.message ?? String(e), 'error');
    }
  };

  // Clustering runs relevant to the active sample (for Explore studio heatmap/MST/abundance)
  const clusterRuns = useMemo(
    () =>
      highDimRuns.filter(
        (r) =>
          (r.summary?.kind === 'flowsom' || r.summary?.kind === 'phenograph' || r.summary?.kind === 'kmeans') &&
          (!r.samples || !activeSample || r.samples.includes(activeSample.id)),
      ),
    [highDimRuns, activeSample],
  );
  const [exploreClusterRunId, setExploreClusterRunId] = useState<string>('');
  const exploreClusterRun = useMemo(
    () => clusterRuns.find((r) => r.id === exploreClusterRunId) ?? clusterRuns[clusterRuns.length - 1] ?? null,
    [clusterRuns, exploreClusterRunId],
  );

  // Can push back if any sample in selectedRun has a concat index map
  const canPushBack = useMemo(() => {
    if (!selectedRun) return false;
    return (selectedRun.samples ?? []).some((sid) => !!engine.getConcatMap(sid));
  }, [selectedRun, ui.dataVersion]);

  // Can infer/extend remaining sample events if selectedRun is an embedding or clustering run on a subset
  const canInferRemaining = useMemo(() => {
    if (!selectedRun || !selectedRun.summary) return false;
    const sid = selectedRun.samples?.[0];
    if (!sid) return false;
    const sd = engine.samples.get(sid);
    if (!sd) return false;
    const s = selectedRun.summary;
    if (s.kind === 'tsne' || s.kind === 'umap') {
      return s.nEmbedded + s.nInferred < sd.ds.eventCount;
    }
    if (s.kind === 'phenograph') {
      return s.nClustered + s.nInferred < sd.ds.eventCount;
    }
    if (s.kind === 'flowsom' || s.kind === 'kmeans') {
      const totalAssigned = s.clusters.reduce((acc, c) => acc + c.count, 0);
      return totalAssigned < sd.ds.eventCount;
    }
    return false;
  }, [selectedRun, ui.dataVersion]);

  // PC1 / PC2 buffers for selected PCA run biplot
  const selectedPcaBuffers = useMemo(() => {
    if (!selectedRun || selectedRun.summary?.kind !== 'pca') return { pc1: null, pc2: null };
    const sid = selectedRun.samples?.[0] ?? activeSample?.id;
    if (!sid) return { pc1: null, pc2: null };
    const cols = engine.getComputedDerived(selectedRun.id, sid);
    return { pc1: cols?.[0] ?? null, pc2: cols?.[1] ?? null };
  }, [selectedRun, activeSample, ui.dataVersion]);

  // Coordinate + inferred-flag buffers for selected t-SNE or UMAP run
  const selectedEmbedBuffers = useMemo(() => {
    if (!selectedRun || (selectedRun.summary?.kind !== 'tsne' && selectedRun.summary?.kind !== 'umap')) {
      return { x: null, y: null, inferred: null };
    }
    const sid = selectedRun.samples?.[0] ?? activeSample?.id;
    if (!sid) return { x: null, y: null, inferred: null };
    const cols = engine.getComputedDerived(selectedRun.id, sid);
    if (!cols) return { x: null, y: null, inferred: null };
    const infIdx = selectedRun.inferredChannel
      ? selectedRun.outputs.findIndex((o) => o.name === selectedRun.inferredChannel)
      : -1;
    return {
      x: cols[0] ?? null,
      y: cols[1] ?? null,
      inferred: infIdx >= 0 ? cols[infIdx] ?? null : null,
    };
  }, [selectedRun, activeSample, ui.dataVersion]);

  if (!loadedSamples.length) {
    return (
      <div className="hd-view">
        <div className="hd-card" style={{ maxWidth: 560, margin: '32px auto' }}>
          <h3 style={{ margin: '0 0 6px' }}>High-Dimensional Analysis</h3>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Open one or more FCS files to run DownSample, Concatenate, PCA, UMAP, t-SNE, FlowSOM, PhenoGraph, or
            k-means. All computations execute locally in a Web Worker and add derived channels directly to your samples.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="hd-view">
      <div className="hd-header">
        <div className="hd-title-block">
          <h2 className="hd-title">High-Dimensional Analysis</h2>
          <span className="hd-sub">
            Local Web Worker toolkit — derived parameters appear natively in plots, gating, statistics, and FCS/CSV exports.
          </span>
        </div>
        <div className="hd-mode-tabs" role="tablist" aria-label="High-dimensional analysis tool">
          {(
            [
              ['downsample', 'DownSample'],
              ['concat', 'Concatenate'],
              ['pca', 'PCA'],
              ['umap', 'UMAP'],
              ['tsne', 't-SNE'],
              ['flowsom', 'FlowSOM'],
              ['phenograph', 'PhenoGraph'],
              ['kmeans', 'k-means'],
              ['explore', 'Explore'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              className={`hd-mode-tab${mode === id ? ' on' : ''}`}
              onClick={() => {
                setMode(id);
                setError(null);
                setPendingMemBypass(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="hd-shell">
        {/* LEFT PARAMETER CONSOLE */}
        <div className="hd-controls">
          {mode === 'concat' ? (
            <div className="hd-card">
              <div className="hd-card-head">
                <h3 className="hd-card-title">1. Samples & Population to Concatenate</h3>
                <div className="row" style={{ gap: 4 }}>
                  <button className="btn xs" type="button" onClick={() => setConcatSampleIds(loadedSamples.map((s) => s.id))}>
                    All
                  </button>
                  <button className="btn xs" type="button" onClick={() => setConcatSampleIds([])}>
                    None
                  </button>
                </div>
              </div>
              <div className="hd-feat-list" style={{ marginBottom: 8 }}>
                {loadedSamples.map((s) => {
                  const checked = concatSampleIds.includes(s.id);
                  const cnt = engine.count(ws, s.id, popId);
                  return (
                    <div key={s.id} className="hd-feat-row">
                      <label>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setConcatSampleIds((prev) =>
                              prev.includes(s.id) ? prev.filter((x) => x !== s.id) : [...prev, s.id],
                            )
                          }
                        />
                        <span>{s.name}</span>
                      </label>
                      <span className="muted num" style={{ fontSize: 11 }}>
                        {cnt.toLocaleString('en-US')}
                      </span>
                    </div>
                  );
                })}
              </div>
              <Field label="Population">
                <Sel value={popId} onChange={setPopId} options={popOptions(ws, null)} />
              </Field>
              <Field label="Output name">
                <input
                  type="text"
                  value={concatName}
                  placeholder={`Concat (${concatSampleIds.length} samples)`}
                  onChange={(e) => setConcatName(e.target.value)}
                />
              </Field>
              <div style={{ margin: '6px 0' }}>
                <Check
                  checked={concatUseEqualN}
                  onChange={setConcatUseEqualN}
                  label="Equal-N events per sample (seeded Fisher-Yates)"
                />
              </div>
              {concatUseEqualN && (
                <Field label="Events / sample">
                  <Num value={concatEqualN} onChange={setConcatEqualN} min={10} max={5000000} step={1000} />
                </Field>
              )}
              <Field label="Random seed">
                <Num value={seed} onChange={setSeed} min={0} max={2147483647} step={1} />
              </Field>
              <div style={{ marginTop: 10, display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn primary sm"
                  style={{ flex: 1 }}
                  disabled={concatSampleIds.length < 2}
                  onClick={handleConcatenate}
                >
                  Create Concatenated Sample
                </button>
              </div>
              {error && <div className="hd-warn">{error}</div>}
            </div>
          ) : mode === 'explore' ? (
            <>
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">1. Sample &amp; Population</h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    {activeEventCount.toLocaleString('en-US')} events
                  </span>
                </div>
                <Field label="Sample">
                  <Sel
                    value={sampleId}
                    onChange={setSampleId}
                    options={loadedSamples.map((s) => ({
                      value: s.id,
                      label: `${s.name} (${s.eventCount.toLocaleString('en-US')})`,
                    }))}
                  />
                </Field>
                <Field label="Population">
                  <Sel value={popId} onChange={setPopId} options={popOptions(ws, activeSample?.id ?? null)} />
                </Field>
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">2. Active Clustering Run</h3>
                </div>
                {clusterRuns.length === 0 ? (
                  <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
                    Run FlowSOM, PhenoGraph, or k-means on this sample to inspect heatmaps, interactive MST, and group
                    abundance comparisons.
                  </p>
                ) : (
                  <Field label="Clustering">
                    <Sel
                      value={exploreClusterRun?.id ?? ''}
                      onChange={setExploreClusterRunId}
                      options={clusterRuns.map((r) => ({ value: r.id, label: r.name }))}
                    />
                  </Field>
                )}
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">3. Derived Channels ({sampleChannels.length})</h3>
                </div>
                <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.5 }}>
                  Use the interactive 2D/3D explorers on the right to color embeddings by cluster, sample overlay, or
                  marker intensity, inspect dendrogram heatmaps, and click any cluster or SOM node to create a native
                  population gate.
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">1. Input Data</h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    {activeEventCount.toLocaleString('en-US')} events
                  </span>
                </div>
                <Field label="Sample">
                  <Sel
                    value={sampleId}
                    onChange={setSampleId}
                    options={loadedSamples.map((s) => ({
                      value: s.id,
                      label: `${s.name} (${s.eventCount.toLocaleString('en-US')})`,
                    }))}
                  />
                </Field>
                <Field label="Population">
                  <Sel value={popId} onChange={setPopId} options={popOptions(ws, activeSample?.id ?? null)} />
                </Field>
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">2. Features ({activeFeatures.length})</h3>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      className="btn xs"
                      type="button"
                      onClick={() => {
                        if (!activeSample) return;
                        setSelectedFeatures(selectDefaultFeatures(ws, [activeSample.id]));
                      }}
                    >
                      Fluorescence
                    </button>
                    <button className="btn xs" type="button" onClick={() => setSelectedFeatures(sampleChannels)}>
                      All
                    </button>
                    <button className="btn xs" type="button" onClick={() => setSelectedFeatures([])}>
                      Clear
                    </button>
                  </div>
                </div>
                <div className="hd-feat-list">
                  {sampleChannels.map((ch) => {
                    const checked = activeFeatures.includes(ch);
                    const disp = channelDisplayName(ws, ch, 'both');
                    const cf = perChannelCofactors[ch] ?? defaultCofactor;
                    return (
                      <div key={ch} className="hd-feat-row">
                        <label title={disp}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedFeatures((prev) =>
                                prev.includes(ch) ? prev.filter((x) => x !== ch) : [...prev, ch],
                              )
                            }
                          />
                          <span>{disp}</span>
                        </label>
                        {transformKind === 'arcsinh' && checked && (
                          <input
                            type="number"
                            className="hd-cofactor-inp"
                            title={`Arcsinh cofactor for ${ch}`}
                            value={cf}
                            min={0.1}
                            step={5}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              if (Number.isFinite(val) && val > 0) {
                                setPerChannelCofactors((prev) => ({ ...prev, [ch]: val }));
                              }
                            }}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                {featWarning && <div className="hd-warn">{featWarning}</div>}
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">3. Transform & Algorithm Settings</h3>
                </div>
                <Field label="Transform">
                  <Sel
                    value={transformKind}
                    onChange={(v) => setTransformKind(v as 'arcsinh' | 'logicle' | 'none')}
                    options={[
                      { value: 'arcsinh', label: 'Arcsinh (asinh(x / c))' },
                      { value: 'logicle', label: 'Logicle (workspace scales)' },
                      { value: 'none', label: 'None (compensated linear)' },
                    ]}
                  />
                </Field>
                {transformKind === 'arcsinh' && (
                  <Field label="Default c">
                    <div className="row" style={{ gap: 4 }}>
                      <Num value={defaultCofactor} onChange={setDefaultCofactor} min={0.1} max={100000} step={5} />
                      <button
                        type="button"
                        className="btn xs"
                        title="Conventional / spectral flow cytometry preset (cofactor = 150)"
                        onClick={() => {
                          setDefaultCofactor(150);
                          setPerChannelCofactors({});
                        }}
                      >
                        Flow 150
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        title="Mass cytometry / CyTOF preset (cofactor = 5)"
                        onClick={() => {
                          setDefaultCofactor(5);
                          setPerChannelCofactors({});
                        }}
                      >
                        CyTOF 5
                      </button>
                    </div>
                  </Field>
                )}

                {mode === 'pca' && (
                  <>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'center', label: 'Center only (covariance)' },
                          { value: 'minmax', label: 'Min-Max [0, 1]' },
                          { value: 'none', label: 'None' },
                        ]}
                      />
                    </Field>
                    <Field label="Components">
                      <Num
                        value={nComponents}
                        onChange={setNComponents}
                        min={1}
                        max={Math.max(1, activeFeatures.length)}
                        step={1}
                      />
                    </Field>
                  </>
                )}

                {mode === 'umap' && (
                  <>
                    <Field label="Dimensions">
                      <Sel
                        value={String(umapDims)}
                        onChange={(v) => setUmapDims(v === '3' ? 3 : 2)}
                        options={[
                          { value: '2', label: '2D (UMAP1, UMAP2)' },
                          { value: '3', label: '3D (UMAP1, UMAP2, UMAP3)' },
                        ]}
                      />
                    </Field>
                    <Field label="n_neighbors">
                      <Num value={umapNeighbors} onChange={setUmapNeighbors} min={2} max={200} step={1} />
                    </Field>
                    <Field label="min_dist">
                      <Num value={umapMinDist} onChange={setUmapMinDist} min={0} max={0.95} step={0.05} />
                    </Field>
                    <Field label="spread">
                      <Num value={umapSpread} onChange={setUmapSpread} min={0.1} max={10} step={0.1} />
                    </Field>
                    <Field label="Distance">
                      <Sel
                        value={metric}
                        onChange={(v) => setMetric(v as DistanceMetric)}
                        options={[
                          { value: 'euclidean', label: 'Euclidean' },
                          { value: 'cosine', label: 'Cosine' },
                          { value: 'manhattan', label: 'Manhattan' },
                        ]}
                      />
                    </Field>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'none', label: 'None (arcsinh / logicle only)' },
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'center', label: 'Center only' },
                          { value: 'minmax', label: 'Min-Max [0, 1]' },
                        ]}
                      />
                    </Field>
                    <Field label="Init">
                      <Sel
                        value={umapInit}
                        onChange={(v) => setUmapInit(v as 'spectral' | 'pca' | 'random')}
                        options={[
                          { value: 'spectral', label: 'Spectral (auto PCA fallback)' },
                          { value: 'pca', label: 'PCA' },
                          { value: 'random', label: 'Random' },
                        ]}
                      />
                    </Field>
                    <div style={{ margin: '4px 0' }}>
                      <Check
                        checked={umapAutoEpochs}
                        onChange={setUmapAutoEpochs}
                        label="Auto epochs (500 small n / 200 large n)"
                      />
                    </div>
                    {!umapAutoEpochs && (
                      <Field label="Epochs">
                        <Num value={umapEpochs} onChange={setUmapEpochs} min={20} max={2000} step={25} />
                      </Field>
                    )}
                    <Field label="Neg. rate">
                      <Num value={umapNegRate} onChange={setUmapNegRate} min={1} max={25} step={1} />
                    </Field>
                    <Field label="Learn rate">
                      <Num value={umapLr} onChange={setUmapLr} min={0.05} max={5} step={0.1} />
                    </Field>
                    <Field label="Max events">
                      <Num value={umapMaxEvents} onChange={setUmapMaxEvents} min={500} max={500000} step={5000} />
                    </Field>
                    <div style={{ margin: '4px 0' }}>
                      <Check
                        checked={umapInfer}
                        onChange={setUmapInfer}
                        label="Infer unembedded events via k=5 NN (flagged)"
                      />
                    </div>
                  </>
                )}

                {mode === 'tsne' && (
                  <>
                    <div className="hd-warn" style={{ marginTop: 0, marginBottom: 8 }}>
                      {TSNE_QUANTITATIVE_DISCLAIMER}
                    </div>
                    <Field label="Dimensions">
                      <Sel
                        value={String(tsneDims)}
                        onChange={(v) => setTsneDims(v === '3' ? 3 : 2)}
                        options={[
                          { value: '2', label: '2D (tSNE1, tSNE2)' },
                          { value: '3', label: '3D (tSNE1, tSNE2, tSNE3)' },
                        ]}
                      />
                    </Field>
                    <Field label="Perplexity">
                      <Num value={tsnePerp} onChange={setTsnePerp} min={5} max={100} step={5} />
                    </Field>
                    <Field label="Iterations">
                      <Num value={tsneIters} onChange={setTsneIters} min={50} max={3000} step={50} />
                    </Field>
                    <div style={{ margin: '4px 0' }}>
                      <Check
                        checked={tsneAutoLr}
                        onChange={setTsneAutoLr}
                        label="opt-SNE auto learning rate max(200, n/exag/4)"
                      />
                    </div>
                    {!tsneAutoLr && (
                      <Field label="Learn rate">
                        <Num value={tsneLr} onChange={setTsneLr} min={10} max={5000} step={25} />
                      </Field>
                    )}
                    <Field label="Early exag.">
                      <Num value={tsneExag} onChange={setTsneExag} min={1} max={30} step={1} />
                    </Field>
                    <Field label="Exag. iters">
                      <Num value={tsneExagIters} onChange={setTsneExagIters} min={0} max={1000} step={25} />
                    </Field>
                    <Field label="BH theta">
                      <Num value={tsneTheta} onChange={setTsneTheta} min={0} max={1} step={0.1} />
                    </Field>
                    <Field label="Init">
                      <Sel
                        value={tsneInit}
                        onChange={(v) => setTsneInit(v as 'pca' | 'random')}
                        options={[
                          { value: 'pca', label: 'PCA (sd = 1e-4, recommended)' },
                          { value: 'random', label: 'Random Gaussian' },
                        ]}
                      />
                    </Field>
                    <Field label="Distance">
                      <Sel
                        value={metric}
                        onChange={(v) => setMetric(v as DistanceMetric)}
                        options={[
                          { value: 'euclidean', label: 'Euclidean' },
                          { value: 'cosine', label: 'Cosine' },
                          { value: 'manhattan', label: 'Manhattan' },
                        ]}
                      />
                    </Field>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'none', label: 'None (arcsinh / logicle only)' },
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'center', label: 'Center only' },
                          { value: 'minmax', label: 'Min-Max [0, 1]' },
                        ]}
                      />
                    </Field>
                    <Field label="Max events">
                      <Num value={tsneMaxEvents} onChange={setTsneMaxEvents} min={500} max={500000} step={5000} />
                    </Field>
                    <div style={{ margin: '4px 0' }}>
                      <Check
                        checked={tsneInfer}
                        onChange={setTsneInfer}
                        label="Infer unembedded events via k=5 NN (flagged)"
                      />
                    </div>
                  </>
                )}

                {mode === 'flowsom' && (
                  <>
                    <Field label="Grid (X × Y)">
                      <div className="row" style={{ gap: 6 }}>
                        <Num value={somGridX} onChange={setSomGridX} min={2} max={25} step={1} />
                        <span className="muted">×</span>
                        <Num value={somGridY} onChange={setSomGridY} min={2} max={25} step={1} />
                      </div>
                    </Field>
                    <Field label="Metaclusters">
                      <Num
                        value={somMeta}
                        onChange={setSomMeta}
                        min={2}
                        max={Math.max(2, somGridX * somGridY - 1)}
                        step={1}
                      />
                    </Field>
                    <Field label="SOM passes">
                      <Num value={somRlen} onChange={setSomRlen} min={1} max={50} step={1} />
                    </Field>
                    <Field label="Consensus runs">
                      <Num value={somConsensusRuns} onChange={setSomConsensusRuns} min={1} max={100} step={5} />
                    </Field>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'minmax', label: 'Min-Max [0, 1] (SOM)' },
                          { value: 'none', label: 'None (arcsinh / logicle only)' },
                          { value: 'center', label: 'Center only' },
                        ]}
                      />
                    </Field>
                  </>
                )}

                {mode === 'phenograph' && (
                  <>
                    <Field label="k neighbours">
                      <Num value={pgK} onChange={setPgK} min={5} max={200} step={5} />
                    </Field>
                    <Field label="Resolution γ">
                      <Num value={pgResolution} onChange={setPgResolution} min={0.1} max={5.0} step={0.1} />
                    </Field>
                    <Field label="Distance">
                      <Sel
                        value={metric}
                        onChange={(v) => setMetric(v as DistanceMetric)}
                        options={[
                          { value: 'euclidean', label: 'Euclidean' },
                          { value: 'cosine', label: 'Cosine' },
                          { value: 'manhattan', label: 'Manhattan' },
                        ]}
                      />
                    </Field>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'none', label: 'None (arcsinh / logicle only)' },
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'center', label: 'Center only' },
                          { value: 'minmax', label: 'Min-Max [0, 1]' },
                        ]}
                      />
                    </Field>
                    <Field label="Max events">
                      <Num value={pgMaxEvents} onChange={setPgMaxEvents} min={500} max={500000} step={5000} />
                    </Field>
                    <div style={{ margin: '4px 0' }}>
                      <Check
                        checked={pgInfer}
                        onChange={setPgInfer}
                        label="Infer unclustered events via k=5 NN vote (flagged)"
                      />
                    </div>
                  </>
                )}

                {mode === 'kmeans' && (
                  <>
                    <Field label="Clusters (k)">
                      <Num value={kmK} onChange={setKmK} min={2} max={100} step={1} />
                    </Field>
                    <Field label="Restarts">
                      <Num value={kmNInit} onChange={setKmNInit} min={1} max={30} step={1} />
                    </Field>
                    <Field label="Max iters">
                      <Num value={kmMaxIter} onChange={setKmMaxIter} min={10} max={500} step={10} />
                    </Field>
                    <Field label="Scaling">
                      <Sel
                        value={scaling}
                        onChange={(v) => setScaling(v as ScalingMode)}
                        options={[
                          { value: 'zscore', label: 'Z-score (mean 0, sd 1)' },
                          { value: 'none', label: 'None (arcsinh / logicle only)' },
                          { value: 'center', label: 'Center only' },
                          { value: 'minmax', label: 'Min-Max [0, 1]' },
                        ]}
                      />
                    </Field>
                  </>
                )}

                {mode === 'downsample' && (
                  <>
                    <Field label="Method">
                      <Sel
                        value={dsMode}
                        onChange={(v) => setDsMode(v as 'random' | 'density' | 'stratified')}
                        options={[
                          { value: 'random', label: 'Random (seeded Fisher-Yates)' },
                          { value: 'density', label: 'Density-dependent (uniform density)' },
                          { value: 'stratified', label: 'Stratified (equal-N per sample / interval)' },
                        ]}
                      />
                    </Field>
                    <Field label={dsMode === 'stratified' ? 'Events / sample' : 'Target events'}>
                      <Num value={dsTarget} onChange={setDsTarget} min={2} max={Math.max(2, activeEventCount)} step={500} />
                    </Field>
                    {dsMode === 'density' && (
                      <>
                        <Field label="k neighbours">
                          <Num value={dsK} onChange={setDsK} min={2} max={100} step={1} />
                        </Field>
                        <Field label="Distance">
                          <Sel
                            value={metric}
                            onChange={(v) => setMetric(v as DistanceMetric)}
                            options={[
                              { value: 'euclidean', label: 'Euclidean' },
                              { value: 'cosine', label: 'Cosine' },
                              { value: 'manhattan', label: 'Manhattan' },
                            ]}
                          />
                        </Field>
                      </>
                    )}
                    <div style={{ margin: '6px 0' }}>
                      <Check
                        checked={dsCreateGate}
                        onChange={setDsCreateGate}
                        label="Create DownSample population gate automatically"
                      />
                    </div>
                  </>
                )}

                <Field label="Random seed">
                  <Num value={seed} onChange={setSeed} min={0} max={2147483647} step={1} />
                </Field>

                <div
                  style={{
                    marginTop: 8,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    fontSize: 11,
                    color: 'var(--muted)',
                  }}
                >
                  <span>Est. working memory</span>
                  <span className="num">
                    {(memCheck.estimatedBytes / (1024 * 1024)).toFixed(1)} MB / {(memCheck.budgetBytes / (1024 * 1024 * 1024)).toFixed(1)} GB
                  </span>
                </div>

                {pendingMemBypass && (
                  <div className="hd-warn">
                    <div>{pendingMemBypass}</div>
                    <div className="row" style={{ gap: 6, marginTop: 6 }}>
                      <button type="button" className="btn xs primary" onClick={() => void handleRun(true)}>
                        Proceed anyway
                      </button>
                      <button type="button" className="btn xs" onClick={() => setPendingMemBypass(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {error && <div className="hd-err">{error}</div>}

                <div style={{ marginTop: 10, display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn primary sm"
                    style={{ flex: 1 }}
                    disabled={running || !activeSample || activeEventCount < 2}
                    onClick={() => void handleRun(false)}
                  >
                    {running
                      ? 'Running…'
                      : mode === 'pca'
                        ? 'Run PCA'
                        : mode === 'umap'
                          ? 'Run UMAP'
                          : mode === 'tsne'
                            ? 'Run t-SNE'
                            : mode === 'flowsom'
                              ? 'Run FlowSOM'
                              : mode === 'phenograph'
                                ? 'Run PhenoGraph'
                                : mode === 'kmeans'
                                  ? 'Run k-means'
                                  : 'Run DownSample'}
                  </button>
                  {running && (
                    <button type="button" className="btn sm" onClick={handleCancel}>
                      Cancel
                    </button>
                  )}
                </div>

                {running && progress && (
                  <div className="hd-progress-box">
                    <div className="hd-progress-track">
                      <div className="hd-progress-fill" style={{ width: `${Math.min(100, Math.max(0, progress.pct))}%` }} />
                    </div>
                    <div className="hd-progress-meta">
                      <span>{progress.stage}</span>
                      <span>{Math.round(progress.pct)}%</span>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* RIGHT RESULTS WORKSPACE */}
        <div className="hd-results">
          {mode === 'explore' && activeSample ? (
            <>
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">2D Derived-Parameter Explorer &amp; Overlays</h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    {activeSample.name} · {activeEventCount.toLocaleString('en-US')} events
                  </span>
                </div>
                <DerivedScatterExplorer
                  ws={ws}
                  sampleId={activeSample.id}
                  popId={popId}
                  highDimRuns={highDimRuns}
                  onCreateGateForCategory={handleCreateCategoryGate}
                />
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">Interactive 3D Scatter (Orbit / Zoom)</h3>
                  <span className="muted" style={{ fontSize: 11 }}>
                    Zero-dependency Canvas 3D projection
                  </span>
                </div>
                <Scatter3dCanvas ws={ws} sampleId={activeSample.id} popId={popId} highDimRuns={highDimRuns} />
              </div>

              {exploreClusterRun &&
                (exploreClusterRun.summary?.kind === 'flowsom' ||
                  exploreClusterRun.summary?.kind === 'phenograph' ||
                  exploreClusterRun.summary?.kind === 'kmeans') && (
                  <>
                    <div className="hd-card">
                      <div className="hd-card-head">
                        <h3 className="hd-card-title">
                          Cluster × Marker Expression Heatmap — {exploreClusterRun.name}
                        </h3>
                      </div>
                      <ClusterHeatmapCanvas
                        ws={ws}
                        defId={exploreClusterRun.id}
                        channels={exploreClusterRun.summary.channels}
                        rows={exploreClusterRun.summary.clusters}
                        onCreateGate={handleCreateClusterGate}
                      />
                    </div>

                    {exploreClusterRun.summary.kind === 'flowsom' && (
                      <div className="hd-card">
                        <div className="hd-card-head">
                          <h3 className="hd-card-title">Interactive FlowSOM MST &amp; Star Plot</h3>
                        </div>
                        <InteractiveFlowSomMst
                          ws={ws}
                          defId={exploreClusterRun.id}
                          summary={exploreClusterRun.summary}
                          onCreateGate={handleCreateClusterGate}
                        />
                      </div>
                    )}

                    <div className="hd-card">
                      <div className="hd-card-head">
                        <h3 className="hd-card-title">
                          Cluster Abundance &amp; Differential Comparison (Mann-Whitney U + BH FDR)
                        </h3>
                      </div>
                      <ClusterAbundancePanel
                        ws={ws}
                        def={exploreClusterRun}
                        onCreateGate={handleCreateClusterGate}
                      />
                    </div>
                  </>
                )}
            </>
          ) : (
            <>
              {/* Live Worker Embedding Preview & KL Curve while t-SNE / UMAP is running */}
              {running && (runningMode === 'tsne' || runningMode === 'umap') && (
            <div className="hd-card">
              <div className="hd-card-head">
                <h3 className="hd-card-title">
                  Live {runningMode === 'tsne' ? 't-SNE' : 'UMAP'} Preview
                </h3>
                <span className="muted num" style={{ fontSize: 11 }}>
                  {progress?.stage ?? 'Initializing…'}
                </span>
              </div>
              <div className={runningMode === 'tsne' ? 'hd-plots-grid' : ''}>
                <EmbeddingScatterCanvas
                  xLabel={runningMode === 'tsne' ? 'tSNE1 (live)' : 'UMAP1 (live)'}
                  yLabel={runningMode === 'tsne' ? 'tSNE2 (live)' : 'UMAP2 (live)'}
                  preview2d={livePreview}
                />
                {runningMode === 'tsne' && (
                  <TsneKlCurveCanvas points={liveKlCurve} earlyExagIters={tsneExagIters} />
                )}
              </div>
            </div>
          )}

          <div className="hd-card">
            <div className="hd-card-head">
              <h3 className="hd-card-title">Computed High-Dim Runs ({highDimRuns.length})</h3>
              {selectedRun && (
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {selectedRun.outputs.length >= 2 && (
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() =>
                        addHighDimPlotToSheet(
                          selectedRun.outputs[0].name,
                          selectedRun.outputs[1].name,
                          selectedRun.provenance.inferredCount ? 'root' : selectedRun.provenance.sourcePopId,
                          selectedRun.samples?.[0],
                        )
                      }
                    >
                      Add {selectedRun.outputs[0].name} vs {selectedRun.outputs[1].name} to Sheet
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn xs"
                    title="Open interactive 2D/3D explorer, cluster overlays, heatmaps, and differential abundance"
                    onClick={() => {
                      if (selectedRun.samples?.[0]) setSampleId(selectedRun.samples[0]);
                      if (
                        selectedRun.summary?.kind === 'flowsom' ||
                        selectedRun.summary?.kind === 'phenograph' ||
                        selectedRun.summary?.kind === 'kmeans'
                      ) {
                        setExploreClusterRunId(selectedRun.id);
                      }
                      setMode('explore');
                    }}
                  >
                    Explore 2D/3D
                  </button>
                  {canInferRemaining && (
                    <button
                      type="button"
                      className="btn xs"
                      title="Extend this embedding or clustering to all remaining unembedded/unclustered events in this sample (flagged as inferred)"
                      onClick={() => handleInferRemaining(selectedRun)}
                    >
                      {selectedRun.summary?.kind === 'flowsom'
                        ? 'Map remaining events (BMU)'
                        : selectedRun.summary?.kind === 'kmeans'
                          ? 'Assign remaining events (centroid)'
                          : 'Infer remaining events (k=5 NN)'}
                    </button>
                  )}
                  {canPushBack && (
                    <button
                      type="button"
                      className="btn xs"
                      title="Push these derived channels back to the original constituent samples"
                      onClick={() => handlePushBack(selectedRun)}
                    >
                      Push back to source samples
                    </button>
                  )}
                  <button type="button" className="btn xs" onClick={() => void handleCopyMethods(selectedRun)}>
                    <Icon.copy /> Copy methods
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    title="Remove this analysis and its derived channels"
                    onClick={() => removeDerived(selectedRun.id)}
                  >
                    <Icon.trash />
                  </button>
                </div>
              )}
            </div>

            {highDimRuns.length === 0 ? (
              <p className="muted" style={{ margin: '6px 0', fontSize: 12 }}>
                No high-dimensional analyses have been run yet. Configure parameters on the left and click Run PCA,
                UMAP, t-SNE, or DownSample.
              </p>
            ) : (
              <div className="hd-run-list">
                {highDimRuns.map((run) => (
                  <div
                    key={run.id}
                    className={`hd-run-item${selectedRun?.id === run.id ? ' on' : ''}`}
                    onClick={() => setSelectedRunId(run.id)}
                  >
                    <div className="hd-run-meta">
                      <span className="hd-run-name">{run.name}</span>
                      <span className="hd-run-sub">{derivedSummary(run)}</span>
                    </div>
                    <span className="muted num" style={{ fontSize: 11 }}>
                      {run.provenance.elapsedMs !== undefined ? `${Math.round(run.provenance.elapsedMs)} ms` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* PCA Summary Plots & Loadings Table */}
          {selectedRun?.summary?.kind === 'pca' && (
            <>
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">PCA Scree Plot &amp; Biplot ({selectedRun.summary.method.toUpperCase()})</h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    Total variance: {selectedRun.summary.totalVariance.toFixed(3)} · {selectedRun.summary.channels.length} features
                  </span>
                </div>
                <div className="hd-plots-grid">
                  <PcaScreeCanvas summary={selectedRun.summary} />
                  <PcaBiplotCanvas
                    summary={selectedRun.summary}
                    pc1={selectedPcaBuffers.pc1}
                    pc2={selectedPcaBuffers.pc2}
                  />
                </div>
              </div>

              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">Eigenvalues &amp; Feature Loadings</h3>
                </div>
                <div className="hd-table-wrap" style={{ marginBottom: 10 }}>
                  <table className="hd-table">
                    <thead>
                      <tr>
                        <th>Component</th>
                        <th>Eigenvalue</th>
                        <th>Variance %</th>
                        <th>Cumulative %</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedRun.summary.eigenvalues.map((ev, i) => (
                        <tr key={i}>
                          <td>PC{i + 1}</td>
                          <td>{ev.toFixed(4)}</td>
                          <td>{selectedRun.summary!.kind === 'pca' ? selectedRun.summary!.variancePct[i].toFixed(2) : ''}</td>
                          <td>{selectedRun.summary!.kind === 'pca' ? selectedRun.summary!.cumulativePct[i].toFixed(2) : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="hd-table-wrap">
                  <table className="hd-table">
                    <thead>
                      <tr>
                        <th>Feature</th>
                        {Array.from({ length: selectedRun.summary.nComponents }, (_, j) => (
                          <th key={j}>PC{j + 1}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {selectedRun.summary.channels.map((ch, i) => (
                        <tr key={ch}>
                          <td>{channelDisplayName(ws, ch, 'both')}</td>
                          {Array.from({ length: selectedRun.summary!.kind === 'pca' ? selectedRun.summary!.nComponents : 0 }, (_, j) => (
                            <td key={j}>{(selectedRun.summary!.kind === 'pca' ? selectedRun.summary!.loadings[i]?.[j] ?? 0 : 0).toFixed(4)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* t-SNE Results Card */}
          {selectedRun?.summary?.kind === 'tsne' && (() => {
            const s: TsneSummary = selectedRun.summary;
            return (
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">
                    t-SNE {s.dims}D Embedding &amp; KL Convergence ({s.theta > 0 ? `Barnes-Hut θ=${s.theta}` : 'Exact'})
                  </h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    Final KL: {s.finalKl.toFixed(4)} · {s.iterationsRun}/{s.maxIterations} iters
                    {s.earlyStopped ? ' (early stopped)' : ''}
                  </span>
                </div>
                <div className="hd-warn" style={{ marginTop: 0, marginBottom: 8 }}>
                  {s.disclaimer}
                </div>
                <div className="hd-plots-grid" style={{ marginBottom: 10 }}>
                  <EmbeddingScatterCanvas
                    xLabel={selectedRun.outputs[0]?.name ?? 'tSNE1'}
                    yLabel={selectedRun.outputs[1]?.name ?? 'tSNE2'}
                    xCol={selectedEmbedBuffers.x}
                    yCol={selectedEmbedBuffers.y}
                    inferredCol={selectedEmbedBuffers.inferred}
                  />
                  <TsneKlCurveCanvas
                    points={s.klCurve}
                    earlyExagIters={Number(selectedRun.provenance.params.earlyExagIters ?? 250)}
                  />
                </div>
                <div className="hd-kv-grid">
                  <div className="hd-kv">
                    <div className="hd-kv-label">Perplexity / Max Err</div>
                    <div className="hd-kv-val">
                      {s.perplexity} (±{s.maxPerplexityError.toExponential(1)})
                    </div>
                  </div>
                  <div className="hd-kv">
                    <div className="hd-kv-label">Learning Rate / Exag</div>
                    <div className="hd-kv-val">
                      {s.learningRate.toFixed(0)} / α={s.earlyExaggeration}
                    </div>
                  </div>
                  <div className="hd-kv">
                    <div className="hd-kv-label">Computed Events</div>
                    <div className="hd-kv-val">{s.nEmbedded.toLocaleString('en-US')}</div>
                  </div>
                  <div className="hd-kv">
                    <div className="hd-kv-label">Inferred Events</div>
                    <div className="hd-kv-val">{s.nInferred.toLocaleString('en-US')}</div>
                  </div>
                  <div className="hd-kv">
                    <div className="hd-kv-label">Init</div>
                    <div className="hd-kv-val">{s.init.toUpperCase()}</div>
                  </div>
                  {s.knnRecall !== undefined && (
                    <div className="hd-kv">
                      <div className="hd-kv-label">kNN Recall (1k check)</div>
                      <div className="hd-kv-val">{(s.knnRecall * 100).toFixed(1)}%</div>
                    </div>
                  )}
                </div>
                {s.dims === 3 && (selectedRun.samples?.[0] ?? activeSample?.id) && (
                  <div style={{ marginTop: 10 }}>
                    <Scatter3dCanvas
                      ws={ws}
                      sampleId={selectedRun.samples?.[0] ?? activeSample!.id}
                      popId={selectedRun.provenance.inferredCount ? 'root' : selectedRun.provenance.sourcePopId}
                      highDimRuns={highDimRuns}
                    />
                  </div>
                )}
              </div>
            );
          })()}

          {/* UMAP Results Card */}
          {selectedRun?.summary?.kind === 'umap' && (() => {
            const s: UmapSummary = selectedRun.summary;
            return (
              <div className="hd-card">
                <div className="hd-card-head">
                  <h3 className="hd-card-title">UMAP {s.dims}D Embedding</h3>
                  <span className="muted num" style={{ fontSize: 11 }}>
                    a={s.a.toFixed(3)}, b={s.b.toFixed(3)} · {s.epochs} epochs · init={s.initUsed}
                  </span>
                </div>
                <div className="hd-plots-grid" style={{ marginBottom: 10 }}>
                  <EmbeddingScatterCanvas
                    xLabel={selectedRun.outputs[0]?.name ?? 'UMAP1'}
                    yLabel={selectedRun.outputs[1]?.name ?? 'UMAP2'}
                    xCol={selectedEmbedBuffers.x}
                    yCol={selectedEmbedBuffers.y}
                    inferredCol={selectedEmbedBuffers.inferred}
                  />
                  <div className="hd-kv-grid" style={{ alignContent: 'start' }}>
                    <div className="hd-kv">
                      <div className="hd-kv-label">n_neighbors</div>
                      <div className="hd-kv-val">{s.nNeighbors}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">min_dist / spread</div>
                      <div className="hd-kv-val">
                        {s.minDist} / {s.spread}
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Curve Fit (a, b)</div>
                      <div className="hd-kv-val">
                        {s.a.toFixed(3)}, {s.b.toFixed(3)}
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Init Used</div>
                      <div className="hd-kv-val">{s.initUsed}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Computed Events</div>
                      <div className="hd-kv-val">{s.nEmbedded.toLocaleString('en-US')}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Inferred Events</div>
                      <div className="hd-kv-val">{s.nInferred.toLocaleString('en-US')}</div>
                    </div>
                    {s.knnRecall !== undefined && (
                      <div className="hd-kv">
                        <div className="hd-kv-label">kNN Recall (1k check)</div>
                        <div className="hd-kv-val">{(s.knnRecall * 100).toFixed(1)}%</div>
                      </div>
                    )}
                  </div>
                </div>
                {s.dims === 3 && (selectedRun.samples?.[0] ?? activeSample?.id) && (
                  <div style={{ marginTop: 10 }}>
                    <Scatter3dCanvas
                      ws={ws}
                      sampleId={selectedRun.samples?.[0] ?? activeSample!.id}
                      popId={selectedRun.provenance.inferredCount ? 'root' : selectedRun.provenance.sourcePopId}
                      highDimRuns={highDimRuns}
                    />
                  </div>
                )}
              </div>
            );
          })()}

          {/* FlowSOM Results Card */}
          {selectedRun?.summary?.kind === 'flowsom' && (() => {
            const s: FlowSomSummary = selectedRun.summary;
            return (
              <>
                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">
                      FlowSOM ({s.gridX}×{s.gridY} SOM · {s.nMetaclusters} Consensus Metaclusters)
                    </h3>
                    <span className="muted num" style={{ fontSize: 11 }}>
                      Channels: {s.metaclusterChannel}, {s.nodeChannel}
                    </span>
                  </div>
                  <div className="hd-kv-grid" style={{ marginBottom: 10 }}>
                    <div className="hd-kv">
                      <div className="hd-kv-label">SOM Grid / Nodes</div>
                      <div className="hd-kv-val">
                        {s.gridX}×{s.gridY} ({s.nNodes})
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Metaclusters</div>
                      <div className="hd-kv-val">{s.nMetaclusters}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">MST Edges</div>
                      <div className="hd-kv-val">{s.mstEdges.length}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Consensus Runs</div>
                      <div className="hd-kv-val">{s.consensusRuns}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Training Passes</div>
                      <div className="hd-kv-val">{s.rlen}</div>
                    </div>
                    {s.inferredCount > 0 && (
                      <div className="hd-kv">
                        <div className="hd-kv-label">Extended (BMU)</div>
                        <div className="hd-kv-val">{s.inferredCount.toLocaleString('en-US')}</div>
                      </div>
                    )}
                  </div>
                  <InteractiveFlowSomMst
                    ws={ws}
                    defId={selectedRun.id}
                    summary={s}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">FlowSOM Expression Heatmap (Dual UPGMA Dendrograms)</h3>
                  </div>
                  <ClusterHeatmapCanvas
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">Cluster Abundance &amp; Group Comparison</h3>
                  </div>
                  <ClusterAbundancePanel ws={ws} def={selectedRun} onCreateGate={handleCreateClusterGate} />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">Metacluster Summary Table</h3>
                  </div>
                  <ClusterSummaryTable
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>
              </>
            );
          })()}

          {/* PhenoGraph Results Card */}
          {selectedRun?.summary?.kind === 'phenograph' && (() => {
            const s: PhenoGraphSummary = selectedRun.summary;
            return (
              <>
                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">
                      PhenoGraph ({s.nClusters} Clusters · Q = {s.modularity.toFixed(4)})
                    </h3>
                    <span className="muted num" style={{ fontSize: 11 }}>
                      Channel: {s.clusterChannel}
                    </span>
                  </div>
                  <div className="hd-kv-grid" style={{ marginBottom: 10 }}>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Clusters</div>
                      <div className="hd-kv-val">{s.nClusters}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Modularity Q</div>
                      <div className="hd-kv-val">{s.modularity.toFixed(4)}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">k / Resolution γ</div>
                      <div className="hd-kv-val">
                        k={s.k} / γ={s.resolution}
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Clustered Events</div>
                      <div className="hd-kv-val">{s.nClustered.toLocaleString('en-US')}</div>
                    </div>
                    {s.nInferred > 0 && (
                      <div className="hd-kv">
                        <div className="hd-kv-label">Inferred (k=5 Vote)</div>
                        <div className="hd-kv-val">{s.nInferred.toLocaleString('en-US')}</div>
                      </div>
                    )}
                    {s.knnRecall !== undefined && (
                      <div className="hd-kv">
                        <div className="hd-kv-label">kNN Recall (1k check)</div>
                        <div className="hd-kv-val">{(s.knnRecall * 100).toFixed(1)}%</div>
                      </div>
                    )}
                  </div>
                  <ClusterHeatmapCanvas
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">Cluster Abundance &amp; Group Comparison</h3>
                  </div>
                  <ClusterAbundancePanel ws={ws} def={selectedRun} onCreateGate={handleCreateClusterGate} />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">PhenoGraph Cluster Table</h3>
                  </div>
                  <ClusterSummaryTable
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>
              </>
            );
          })()}

          {/* k-means Results Card */}
          {selectedRun?.summary?.kind === 'kmeans' && (() => {
            const s: KMeansSummary = selectedRun.summary;
            return (
              <>
                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">
                      k-means (k = {s.k} · best of {s.nInit} restarts)
                    </h3>
                    <span className="muted num" style={{ fontSize: 11 }}>
                      Channel: {s.clusterChannel}
                    </span>
                  </div>
                  <div className="hd-kv-grid" style={{ marginBottom: 10 }}>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Clusters (k)</div>
                      <div className="hd-kv-val">{s.k}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Inertia (WCSS)</div>
                      <div className="hd-kv-val">{s.inertia.toFixed(1)}</div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Iterations / Restarts</div>
                      <div className="hd-kv-val">
                        {s.iterationsRun} / {s.nInit}
                      </div>
                    </div>
                    {s.inferredCount > 0 && (
                      <div className="hd-kv">
                        <div className="hd-kv-label">Assigned (Centroid)</div>
                        <div className="hd-kv-val">{s.inferredCount.toLocaleString('en-US')}</div>
                      </div>
                    )}
                  </div>
                  <ClusterHeatmapCanvas
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">Cluster Abundance &amp; Group Comparison</h3>
                  </div>
                  <ClusterAbundancePanel ws={ws} def={selectedRun} onCreateGate={handleCreateClusterGate} />
                </div>

                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">k-means Cluster Table</h3>
                  </div>
                  <ClusterSummaryTable
                    ws={ws}
                    defId={selectedRun.id}
                    channels={s.channels}
                    rows={s.clusters}
                    onCreateGate={handleCreateClusterGate}
                  />
                </div>
              </>
            );
          })()}

          {/* DownSample Summary Card */}
          {selectedRun?.summary?.kind === 'downsample' && (
            <div className="hd-card">
              <div className="hd-card-head">
                <h3 className="hd-card-title">DownSample Summary</h3>
              </div>
              <div className="hd-kv-grid">
                <div className="hd-kv">
                  <div className="hd-kv-label">Mode</div>
                  <div className="hd-kv-val">{selectedRun.summary.mode}</div>
                </div>
                <div className="hd-kv">
                  <div className="hd-kv-label">Kept / Total</div>
                  <div className="hd-kv-val">
                    {selectedRun.summary.keptEvents.toLocaleString('en-US')} / {selectedRun.summary.totalEvents.toLocaleString('en-US')}
                  </div>
                </div>
                <div className="hd-kv">
                  <div className="hd-kv-label">Flag Channel</div>
                  <div className="hd-kv-val">{selectedRun.summary.flagChannel}</div>
                </div>
                {selectedRun.summary.dEff !== undefined && (
                  <div className="hd-kv">
                    <div className="hd-kv-label">k / D_eff</div>
                    <div className="hd-kv-val">
                      k={selectedRun.summary.k}, D={selectedRun.summary.dEff}
                    </div>
                  </div>
                )}
                {selectedRun.summary.knnRecall !== undefined && (
                  <div className="hd-kv">
                    <div className="hd-kv-label">kNN Recall (1k check)</div>
                    <div className="hd-kv-val">{(selectedRun.summary.knnRecall * 100).toFixed(1)}%</div>
                  </div>
                )}
              </div>
            </div>
          )}

              {/* Provenance & Methods Text */}
              {selectedRun && (
                <div className="hd-card">
                  <div className="hd-card-head">
                    <h3 className="hd-card-title">Analysis Provenance &amp; Methods Text</h3>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className="muted num" style={{ fontSize: 11 }}>
                        Seed: {selectedRun.provenance.seed} · {selectedRun.provenance.algorithmId} v{selectedRun.provenance.algorithmVersion}
                      </span>
                      <button
                        type="button"
                        className="btn xs"
                        title="Download a publication-ready Methods & Reproducibility report for all High-Dim runs in this workspace"
                        onClick={() => void handleExportAllMethods()}
                      >
                        Export All Methods (.txt)
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        title="Download structured provenance records for all High-Dim runs as JSON"
                        onClick={() => void handleExportProvenanceJson()}
                      >
                        Export Provenance (.json)
                      </button>
                    </div>
                  </div>
                  <div className="hd-kv-grid" style={{ marginBottom: 8 }}>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Timestamp</div>
                      <div className="hd-kv-val" style={{ fontSize: 11 }}>
                        {new Date(selectedRun.provenance.timestamp).toLocaleString()}
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Transform / Scaling</div>
                      <div className="hd-kv-val" style={{ fontSize: 11 }}>
                        {selectedRun.provenance.transform.kind === 'arcsinh'
                          ? `arcsinh (c=${selectedRun.provenance.transform.defaultCofactor})`
                          : selectedRun.provenance.transform.kind}{' '}
                        · {selectedRun.provenance.scaling}
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Metric / Features</div>
                      <div className="hd-kv-val" style={{ fontSize: 11 }}>
                        {selectedRun.provenance.metric} · {selectedRun.provenance.features.length} ch
                      </div>
                    </div>
                    <div className="hd-kv">
                      <div className="hd-kv-label">Computed / Inferred</div>
                      <div className="hd-kv-val" style={{ fontSize: 11 }}>
                        {selectedRun.provenance.nEventsComputed.toLocaleString('en-US')} / {(selectedRun.provenance.inferredCount ?? 0).toLocaleString('en-US')}
                      </div>
                    </div>
                  </div>
                  <pre className="hd-methods-pre">{formatMethodsText(selectedRun.provenance, selectedRun.summary)}</pre>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
