// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Phase (4) High-Dimensional Visualisations & Statistical Comparison:
// - ClusterHeatmapCanvas: Cluster × marker heatmap with dual UPGMA dendrograms & abundance bars
// - InteractiveFlowSomMst: Interactive FlowSOM MST & radial star-plot viewer with pan/zoom & node gating
// - DerivedScatterExplorer: Derived-parameter 2D scatter colored by density, cluster, sample overlay, marker, or inferred
// - Scatter3dCanvas: Zero-dependency Canvas 3D scatter with interactive orbit, zoom, presets, and depth sorting
// - ClusterAbundancePanel: Per-sample stacked bars + Group A vs B Mann-Whitney U + Benjamini-Hochberg FDR + Volcano plot

import { useEffect, useMemo, useRef, useState } from 'react';
import type { HighDimDerived } from '../core/derived';
import { engine } from '../core/engine';
import { channelDisplayName, type Workspace } from '../core/model';
import { makeScale } from '../core/transforms';
import type { HierarchicalMerge } from '../highdim/clusterUtils';
import {
  buildClusterHeatmapData,
  compareClusterAbundance,
  formatAbundanceComparisonCsv,
  formatHeatmapCsv,
  type ClusterAbundanceComparisonRow,
  type HeatmapNormMode,
  type HeatmapStatMode,
} from '../highdim/stats';
import type { ClusterTableRow, FlowSomSummary } from '../highdim/types';
import { colormapColor, colormapLUT } from '../render/colormaps';
import { addHighDimPlotToSheet } from '../state/highdimOps';

export const CLUSTER_PALETTE = [
  '#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed',
  '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5',
  '#0d9488', '#be123c', '#ca8a04', '#9333ea', '#0284c7',
  '#b45309', '#15803d', '#be185d', '#1d4ed8', '#991b1b',
];

function clusterColor(id: number): string {
  const idx = Math.max(0, Math.round(id) - 1);
  return CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length];
}

/** Diverging blue-white-red color for z-scored heatmaps (t in [0, 1], 0.5 = white). */
function divergingBwrColor(tIn: number): string {
  const t = Math.max(0, Math.min(1, tIn));
  if (t <= 0.5) {
    const f = t * 2;
    const r = Math.round(33 + (248 - 33) * f);
    const g = Math.round(102 + (249 - 102) * f);
    const b = Math.round(172 + (250 - 172) * f);
    return `rgb(${r},${g},${b})`;
  }
  const f = (t - 0.5) * 2;
  const r = Math.round(248 + (178 - 248) * f);
  const g = Math.round(249 + (24 - 249) * f);
  const b = Math.round(250 + (43 - 250) * f);
  return `rgb(${r},${g},${b})`;
}

function heatColor(cmap: string, t: number): string {
  if (cmap === 'bwr') return divergingBwrColor(t);
  return colormapColor(cmap, t);
}

function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Compute robust [p2, p98] bounds on a sampled Float32Array for continuous marker coloring. */
function quantileBounds(arr: Float32Array, indices: Uint32Array | Int32Array | null): [number, number] {
  const n = indices ? indices.length : arr.length;
  const step = Math.max(1, Math.floor(n / 4000));
  const samp: number[] = [];
  for (let i = 0; i < n; i += step) {
    const v = arr[indices ? indices[i] : i];
    if (Number.isFinite(v)) samp.push(v);
  }
  if (samp.length === 0) return [0, 1];
  samp.sort((a, b) => a - b);
  const lo = samp[Math.floor(samp.length * 0.02)];
  const hi = samp[Math.min(samp.length - 1, Math.floor(samp.length * 0.98))];
  return hi > lo ? [lo, hi] : [lo - 1, hi + 1];
}

/** Map a raw channel value into normalized display value for continuous marker coloring. */
function prepareColorChannel(
  ws: Workspace,
  sampleId: string,
  channelName: string,
  raw: Float32Array,
  indices: Uint32Array | Int32Array,
): { vals: Float32Array; lo: number; hi: number } {
  const sc = makeScale(engine.scaleFor(ws, channelName, sampleId));
  const out = new Float32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = raw[indices[i]];
    out[i] = Number.isFinite(v) ? sc.fwd(v) : NaN;
  }
  const [lo, hi] = quantileBounds(out, null);
  return { vals: out, lo, hi };
}

/** Draw a horizontal (left) or vertical (top) UPGMA dendrogram from merge tree & leaf order. */
function drawDendrogram(
  ctx: CanvasRenderingContext2D,
  nLeaves: number,
  leafOrder: number[],
  merges: HierarchicalMerge[],
  orientation: 'left' | 'top',
  x0: number,
  y0: number,
  w: number,
  h: number,
  strokeStyle: string,
): void {
  if (nLeaves < 2 || merges.length === 0) return;
  const leafSlot = new Map<number, number>();
  leafOrder.forEach((leaf, pos) => leafSlot.set(leaf, pos));

  const maxDist = Math.max(1e-6, ...merges.map((m) => m.distance));
  const nodePos = new Float64Array(nLeaves + merges.length);
  const nodeDepth = new Float64Array(nLeaves + merges.length);
  for (let i = 0; i < nLeaves; i++) {
    nodePos[i] = leafSlot.get(i) ?? i;
    nodeDepth[i] = 0;
  }

  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1.1;
  ctx.beginPath();

  for (let m = 0; m < merges.length; m++) {
    const { left, right, distance } = merges[m];
    const id = nLeaves + m;
    const pL = nodePos[left];
    const pR = nodePos[right];
    const dL = nodeDepth[left];
    const dR = nodeDepth[right];
    const dCur = Math.max(distance, dL, dR);
    nodePos[id] = 0.5 * (pL + pR);
    nodeDepth[id] = dCur;

    if (orientation === 'left') {
      const cellH = h / nLeaves;
      const yL = y0 + (pL + 0.5) * cellH;
      const yR = y0 + (pR + 0.5) * cellH;
      const xL = x0 + w - (dL / maxDist) * (w - 4);
      const xR = x0 + w - (dR / maxDist) * (w - 4);
      const xCur = x0 + w - (dCur / maxDist) * (w - 4);
      ctx.moveTo(xL, yL);
      ctx.lineTo(xCur, yL);
      ctx.lineTo(xCur, yR);
      ctx.lineTo(xR, yR);
    } else {
      const cellW = w / nLeaves;
      const xL = x0 + (pL + 0.5) * cellW;
      const xR = x0 + (pR + 0.5) * cellW;
      const yL = y0 + h - (dL / maxDist) * (h - 4);
      const yR = y0 + h - (dR / maxDist) * (h - 4);
      const yCur = y0 + h - (dCur / maxDist) * (h - 4);
      ctx.moveTo(xL, yL);
      ctx.lineTo(xL, yCur);
      ctx.lineTo(xR, yCur);
      ctx.lineTo(xR, yR);
    }
  }
  ctx.stroke();
  ctx.restore();
}

// ============================================================================
// 1. CLUSTER × MARKER EXPRESSION HEATMAP WITH DUAL HIERARCHICAL DENDROGRAMS
// ============================================================================

export function ClusterHeatmapCanvas({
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
  const [statMode, setStatMode] = useState<HeatmapStatMode>('median');
  const [normMode, setNormMode] = useState<HeatmapNormMode>('zscore');
  const [clusterMode, setClusterMode] = useState<'both' | 'rows' | 'none'>('both');
  const [cmap, setCmap] = useState<string>('bwr');
  const [hoverInfo, setHoverInfo] = useState<{
    rowIdx: number;
    colIdx: number;
  } | null>(null);
  const [selectedRowIdx, setSelectedRowIdx] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layoutRef = useRef<{
    gridX: number;
    gridY: number;
    gridW: number;
    gridH: number;
    cellW: number;
    cellH: number;
  }>({ gridX: 0, gridY: 0, gridW: 0, gridH: 0, cellW: 1, cellH: 1 });

  const heatmap = useMemo(
    () =>
      buildClusterHeatmapData(rows, channels, {
        statMode,
        normMode,
        clusterRows: clusterMode !== 'none',
        clusterCols: clusterMode === 'both',
      }),
    [rows, channels, statMode, normMode, clusterMode],
  );

  // Switch sensible default colormap when toggling between zscore and non-diverging modes
  const effectiveCmap = cmap === 'bwr' && normMode !== 'zscore' ? 'viridis' : cmap;

  const canvasHeight = Math.max(250, Math.min(560, 118 + rows.length * 22));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(360, Math.round(rect.width));
    const h = canvasHeight;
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

    const nR = heatmap.rowOrder.length;
    const nC = heatmap.colOrder.length;
    if (nR === 0 || nC === 0) return;

    const dendL = clusterMode !== 'none' && nR >= 2 ? 42 : 6;
    const dendT = clusterMode === 'both' && nC >= 2 ? 36 : 12;
    const labelL = 94;
    const barR = 78;
    const labelB = 72;

    const gridX = dendL + labelL;
    const gridY = dendT + 6;
    const gridW = Math.max(80, w - gridX - barR - 10);
    const gridH = Math.max(60, h - gridY - labelB);
    const cellW = gridW / nC;
    const cellH = gridH / nR;
    layoutRef.current = { gridX, gridY, gridW, gridH, cellW, cellH };

    // Left dendrogram (clusters)
    if (clusterMode !== 'none' && nR >= 2) {
      drawDendrogram(ctx, nR, heatmap.rowOrder, heatmap.rowMerges, 'left', 4, gridY, dendL - 6, gridH, muted);
    }
    // Top dendrogram (markers)
    if (clusterMode === 'both' && nC >= 2) {
      drawDendrogram(ctx, nC, heatmap.colOrder, heatmap.colMerges, 'top', gridX, 4, gridW, dendT - 2, muted);
    }

    // Colorbar legend (top-left above row labels)
    const cbW = Math.min(82, labelL - 8);
    const cbX = dendL + 4;
    const cbY = 8;
    for (let px = 0; px < cbW; px++) {
      ctx.fillStyle = heatColor(effectiveCmap, px / Math.max(1, cbW - 1));
      ctx.fillRect(cbX + px, cbY, 1.5, 8);
    }
    ctx.strokeStyle = line;
    ctx.lineWidth = 0.7;
    ctx.strokeRect(cbX, cbY, cbW, 8);
    ctx.fillStyle = muted;
    ctx.font = '9px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(heatmap.valueMin.toFixed(1), cbX, cbY + 10);
    ctx.textAlign = 'right';
    ctx.fillText(heatmap.valueMax.toFixed(1), cbX + cbW, cbY + 10);

    // Heatmap cells
    for (let rPos = 0; rPos < nR; rPos++) {
      const rIdx = heatmap.rowOrder[rPos];
      const y = gridY + rPos * cellH;
      for (let cPos = 0; cPos < nC; cPos++) {
        const cIdx = heatmap.colOrder[cPos];
        const x = gridX + cPos * cellW;
        ctx.fillStyle = heatColor(effectiveCmap, heatmap.norm01[rIdx][cIdx]);
        ctx.fillRect(x, y, cellW + 0.4, cellH + 0.4);
      }
    }

    // Subtle grid border
    ctx.strokeStyle = line;
    ctx.lineWidth = 0.8;
    ctx.strokeRect(gridX, gridY, gridW, gridH);

    // Selected / hovered highlight
    if (selectedRowIdx !== null) {
      const rPos = heatmap.rowOrder.indexOf(selectedRowIdx);
      if (rPos >= 0) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.strokeRect(gridX - 1, gridY + rPos * cellH, gridW + 2, cellH);
      }
    }
    if (hoverInfo) {
      const rPos = heatmap.rowOrder.indexOf(hoverInfo.rowIdx);
      const cPos = heatmap.colOrder.indexOf(hoverInfo.colIdx);
      if (rPos >= 0 && cPos >= 0) {
        ctx.strokeStyle = fg;
        ctx.lineWidth = 1.6;
        ctx.strokeRect(gridX + cPos * cellW, gridY + rPos * cellH, cellW, cellH);
      }
    }

    // Row labels + color swatches + right abundance bars
    const maxPct = Math.max(1, ...rows.map((r) => r.pct));
    ctx.font = '10.5px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (let rPos = 0; rPos < nR; rPos++) {
      const rIdx = heatmap.rowOrder[rPos];
      const row = rows[rIdx];
      const cy = gridY + (rPos + 0.5) * cellH;
      const col = clusterColor(row.id);

      // Cluster swatch
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(dendL + 8, cy, 3.8, 0, Math.PI * 2);
      ctx.fill();

      // Cluster name
      ctx.fillStyle = selectedRowIdx === rIdx ? accent : fg;
      ctx.textAlign = 'left';
      const lbl = row.label.length > 13 ? row.label.slice(0, 12) + '…' : row.label;
      ctx.fillText(lbl, dendL + 16, cy);

      // Abundance bar on right
      const bx = gridX + gridW + 6;
      const bwMax = barR - 36;
      const bw = Math.max(2, (row.pct / maxPct) * bwMax);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.72;
      ctx.fillRect(bx, cy - Math.min(6, cellH * 0.34), bw, Math.min(12, cellH * 0.68));
      ctx.globalAlpha = 1;

      ctx.fillStyle = muted;
      ctx.font = '9.5px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(`${row.pct.toFixed(1)}%`, bx + bw + 3, cy);
      ctx.font = '10.5px system-ui, sans-serif';
    }

    // Column (marker) rotated labels at bottom
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = fg;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let cPos = 0; cPos < nC; cPos++) {
      const cIdx = heatmap.colOrder[cPos];
      const cx = gridX + (cPos + 0.5) * cellW;
      const ch = channels[cIdx];
      const short = ch.length > 14 ? ch.slice(0, 13) + '…' : ch;
      ctx.save();
      ctx.translate(cx, gridY + gridH + 6);
      ctx.rotate(-Math.PI / 3.2);
      ctx.fillText(short, 0, 0);
      ctx.restore();
    }
  }, [heatmap, rows, channels, effectiveCmap, clusterMode, hoverInfo, selectedRowIdx, canvasHeight]);

  const hitCell = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const L = layoutRef.current;
    if (x < L.gridX || x > L.gridX + L.gridW || y < L.gridY || y > L.gridY + L.gridH) return null;
    const cPos = Math.min(heatmap.colOrder.length - 1, Math.max(0, Math.floor((x - L.gridX) / L.cellW)));
    const rPos = Math.min(heatmap.rowOrder.length - 1, Math.max(0, Math.floor((y - L.gridY) / L.cellH)));
    return { rowIdx: heatmap.rowOrder[rPos], colIdx: heatmap.colOrder[cPos] };
  };

  const activeRow = selectedRowIdx !== null ? rows[selectedRowIdx] : null;

  return (
    <div>
      <div className="hd-toolbar">
        <label>
          Stat
          <select value={statMode} onChange={(e) => setStatMode(e.target.value as HeatmapStatMode)}>
            <option value="median">Median</option>
            <option value="mean">Mean</option>
          </select>
        </label>
        <label>
          Scale
          <select value={normMode} onChange={(e) => setNormMode(e.target.value as HeatmapNormMode)}>
            <option value="zscore">Column Z-score (±2.5)</option>
            <option value="minmax">Per-marker [0, 1]</option>
            <option value="raw">Raw prepared</option>
          </select>
        </label>
        <label>
          Dendrograms
          <select value={clusterMode} onChange={(e) => setClusterMode(e.target.value as 'both' | 'rows' | 'none')}>
            <option value="both">Rows &amp; Markers (UPGMA)</option>
            <option value="rows">Rows only</option>
            <option value="none">Keep ID order</option>
          </select>
        </label>
        <label>
          Palette
          <select value={cmap} onChange={(e) => setCmap(e.target.value)}>
            <option value="bwr">Blue–White–Red (Z)</option>
            <option value="viridis">Viridis</option>
            <option value="plasma">Plasma</option>
            <option value="cividis">Cividis</option>
            <option value="magma">Magma</option>
          </select>
        </label>
        <button
          type="button"
          className="btn xs"
          style={{ marginLeft: 'auto' }}
          onClick={() => downloadCsv(`cluster_heatmap_${defId}.csv`, formatHeatmapCsv(rows, channels, heatmap))}
        >
          Export CSV
        </button>
      </div>

      <div className="hd-canvas-tall" style={{ height: canvasHeight }}>
        <canvas
          ref={canvasRef}
          aria-label="Cluster expression heatmap with hierarchical clustering dendrograms"
          style={{ cursor: 'pointer' }}
          onMouseMove={(e) => setHoverInfo(hitCell(e))}
          onMouseLeave={() => setHoverInfo(null)}
          onClick={(e) => {
            const hit = hitCell(e);
            if (hit) setSelectedRowIdx(hit.rowIdx);
          }}
        />
      </div>

      <div className="hd-inspector-bar">
        <span className="num">
          {hoverInfo ? (
            <>
              <strong>{rows[hoverInfo.rowIdx].label}</strong> ×{' '}
              <strong>{channelDisplayName(ws, channels[hoverInfo.colIdx], 'both')}</strong>:{' '}
              {statMode} = {heatmap.raw[hoverInfo.rowIdx][hoverInfo.colIdx].toFixed(3)}
              {normMode === 'zscore'
                ? ` (z = ${heatmap.normVal[hoverInfo.rowIdx][hoverInfo.colIdx].toFixed(2)})`
                : normMode === 'minmax'
                  ? ` (norm = ${heatmap.normVal[hoverInfo.rowIdx][hoverInfo.colIdx].toFixed(2)})`
                  : ''}
            </>
          ) : activeRow ? (
            <>
              Selected: <strong>{activeRow.label}</strong> ({activeRow.count.toLocaleString('en-US')} events,{' '}
              {activeRow.pct.toFixed(2)}%)
            </>
          ) : (
            <span className="muted">Hover a cell to inspect expression; click a row to select &amp; gate.</span>
          )}
        </span>
        {activeRow && (
          <button
            type="button"
            className="btn xs primary"
            onClick={() => onCreateGate(defId, activeRow.id, activeRow.label)}
          >
            + Gate {activeRow.label}
          </button>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 2. INTERACTIVE FLOWSOM MST & RADIAL STAR-PLOT VIEWER
// ============================================================================

export function InteractiveFlowSomMst({
  ws,
  defId,
  summary,
  onCreateGate,
}: {
  ws: Workspace;
  defId: string;
  summary: FlowSomSummary;
  onCreateGate: (defId: string, clusterId: number, label: string, channelOverride?: string) => void;
}) {
  const [colorMode, setColorMode] = useState<'metacluster' | 'marker' | 'star'>('metacluster');
  const [markerIdx, setMarkerIdx] = useState<number>(0);
  const [starCount, setStarCount] = useState<number>(Math.min(6, summary.channels.length));
  const [cmap, setCmap] = useState<string>('viridis');
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [selectedNode, setSelectedNode] = useState<number | null>(null);
  const [hoverNode, setHoverNode] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ dragging: boolean; moved: boolean; startX: number; startY: number; origX: number; origY: number }>({
    dragging: false,
    moved: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });
  const screenNodesRef = useRef<{ x: number; y: number; r: number }[]>([]);

  const safeMarkerIdx = Math.min(markerIdx, Math.max(0, summary.channels.length - 1));

  // Normalize each marker across nodes to [0, 1] for marker coloring and star plots
  const nodeMarkerNorm = useMemo(() => {
    const p = summary.channels.length;
    const m = summary.nNodes;
    const mins = new Float64Array(p).fill(Infinity);
    const maxs = new Float64Array(p).fill(-Infinity);
    for (let i = 0; i < m; i++) {
      const med = summary.nodeMedians[i];
      if (!med) continue;
      for (let j = 0; j < p; j++) {
        const v = med[j] ?? 0;
        if (v < mins[j]) mins[j] = v;
        if (v > maxs[j]) maxs[j] = v;
      }
    }
    const norm: number[][] = Array.from({ length: m }, (_, i) => {
      const med = summary.nodeMedians[i] ?? [];
      return Array.from({ length: p }, (__, j) => {
        const span = maxs[j] - mins[j];
        return span > 1e-9 ? Math.max(0, Math.min(1, ((med[j] ?? 0) - mins[j]) / span)) : 0.5;
      });
    });
    return { norm, mins, maxs };
  }, [summary]);

  // Top-variance markers for star plot
  const starMarkers = useMemo(() => {
    const k = Math.max(3, Math.min(starCount, summary.channels.length));
    const variances = summary.channels.map((_, j) => {
      let s = 0;
      let s2 = 0;
      for (let i = 0; i < summary.nNodes; i++) {
        const v = summary.nodeMedians[i]?.[j] ?? 0;
        s += v;
        s2 += v * v;
      }
      const mu = s / Math.max(1, summary.nNodes);
      return { idx: j, v: s2 / Math.max(1, summary.nNodes) - mu * mu };
    });
    variances.sort((a, b) => b.v - a.v);
    return variances.slice(0, k).map((x) => x.idx);
  }, [summary, starCount]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width));
    const h = Math.max(280, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';

    ctx.clearRect(0, 0, w, h);

    const pad = 26;
    const cx = w * 0.5 + pan.x;
    const cy = h * 0.5 + pan.y;
    const scale = Math.min(w - 2 * pad, h - 2 * pad) * 0.46 * zoom;
    const sx = (x: number) => cx + x * scale;
    const sy = (y: number) => cy - y * scale;

    // MST edges
    ctx.strokeStyle = line;
    ctx.lineWidth = 1.25;
    for (const e of summary.mstEdges) {
      const pu = summary.mstLayout[e.u];
      const pv = summary.mstLayout[e.v];
      if (!pu || !pv) continue;
      ctx.beginPath();
      ctx.moveTo(sx(pu[0]), sy(pu[1]));
      ctx.lineTo(sx(pv[0]), sy(pv[1]));
      ctx.stroke();
    }

    const maxCnt = Math.max(1, ...summary.nodeCounts);
    const screenPts: { x: number; y: number; r: number }[] = [];

    for (let i = 0; i < summary.nNodes; i++) {
      const pt = summary.mstLayout[i];
      if (!pt) {
        screenPts.push({ x: -999, y: -999, r: 0 });
        continue;
      }
      const x = sx(pt[0]);
      const y = sy(pt[1]);
      const baseR = (colorMode === 'star' ? 6 : 3.5) + (colorMode === 'star' ? 12 : 9.5) * Math.sqrt(summary.nodeCounts[i] / maxCnt);
      const r = Math.min(28, baseR * Math.sqrt(zoom));
      screenPts.push({ x, y, r });

      const mc = summary.nodeMetacluster[i] ?? 1;
      const mcCol = clusterColor(mc);

      if (colorMode === 'star' && starMarkers.length >= 3) {
        // Metacluster halo disk
        ctx.fillStyle = mcCol;
        ctx.globalAlpha = 0.22;
        ctx.beginPath();
        ctx.arc(x, y, r + 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;

        // Radial star wedges
        const kStar = starMarkers.length;
        const stepAngle = (Math.PI * 2) / kStar;
        for (let s = 0; s < kStar; s++) {
          const mIdx = starMarkers[s];
          const val01 = nodeMarkerNorm.norm[i]?.[mIdx] ?? 0;
          const wr = Math.max(1.5, r * (0.15 + 0.85 * val01));
          const a0 = -Math.PI / 2 + s * stepAngle;
          const a1 = a0 + stepAngle;
          ctx.fillStyle = CLUSTER_PALETTE[s % CLUSTER_PALETTE.length];
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.arc(x, y, wr, a0, a1);
          ctx.closePath();
          ctx.fill();
        }
        ctx.strokeStyle = mcCol;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(x, y, r + 2.5, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        const fill =
          colorMode === 'marker'
            ? colormapColor(cmap, nodeMarkerNorm.norm[i]?.[safeMarkerIdx] ?? 0)
            : mcCol;
        ctx.fillStyle = fill;
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = fg;
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }

      if (i === selectedNode || i === hoverNode) {
        ctx.strokeStyle = fg;
        ctx.lineWidth = i === selectedNode ? 2.4 : 1.5;
        ctx.beginPath();
        ctx.arc(x, y, r + 4, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    screenNodesRef.current = screenPts;

    // Legend overlay (top-left)
    if (colorMode === 'marker' && summary.channels[safeMarkerIdx]) {
      const cbX = 10;
      const cbY = 10;
      const cbW = 100;
      for (let px = 0; px < cbW; px++) {
        ctx.fillStyle = colormapColor(cmap, px / (cbW - 1));
        ctx.fillRect(cbX + px, cbY, 1.5, 9);
      }
      ctx.strokeStyle = line;
      ctx.lineWidth = 0.7;
      ctx.strokeRect(cbX, cbY, cbW, 9);
      ctx.fillStyle = fg;
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(summary.channels[safeMarkerIdx], cbX, cbY + 12);
      ctx.fillStyle = muted;
      ctx.fillText(nodeMarkerNorm.mins[safeMarkerIdx].toFixed(1), cbX, cbY + 24);
      ctx.textAlign = 'right';
      ctx.fillText(nodeMarkerNorm.maxs[safeMarkerIdx].toFixed(1), cbX + cbW, cbY + 24);
    } else if (colorMode === 'star') {
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      starMarkers.forEach((mIdx, s) => {
        const ly = 14 + s * 13;
        ctx.fillStyle = CLUSTER_PALETTE[s % CLUSTER_PALETTE.length];
        ctx.fillRect(10, ly - 4, 8, 8);
        ctx.fillStyle = fg;
        ctx.fillText(summary.channels[mIdx] ?? `M${mIdx + 1}`, 22, ly);
      });
    }
  }, [summary, colorMode, safeMarkerIdx, starMarkers, cmap, zoom, pan, selectedNode, hoverNode, nodeMarkerNorm]);

  const hitNode = (clientX: number, clientY: number, target: HTMLCanvasElement): number | null => {
    const rect = target.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = -1;
    let bestD = Infinity;
    const pts = screenNodesRef.current;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.hypot(x - pts[i].x, y - pts[i].y);
      if (d <= Math.max(8, pts[i].r + 4) && d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best >= 0 ? best : null;
  };

  const inspectIdx = hoverNode ?? selectedNode;
  const totalEvents = useMemo(() => summary.nodeCounts.reduce((a, b) => a + b, 0), [summary]);

  return (
    <div>
      <div className="hd-toolbar">
        <label>
          Color
          <select value={colorMode} onChange={(e) => setColorMode(e.target.value as 'metacluster' | 'marker' | 'star')}>
            <option value="metacluster">Metacluster</option>
            <option value="marker">Marker expression</option>
            <option value="star">Star plot (top markers)</option>
          </select>
        </label>
        {colorMode === 'marker' && (
          <>
            <label>
              Marker
              <select value={safeMarkerIdx} onChange={(e) => setMarkerIdx(Number(e.target.value))}>
                {summary.channels.map((ch, idx) => (
                  <option key={ch} value={idx}>
                    {channelDisplayName(ws, ch, 'both')}
                  </option>
                ))}
              </select>
            </label>
            <select value={cmap} onChange={(e) => setCmap(e.target.value)}>
              <option value="viridis">Viridis</option>
              <option value="plasma">Plasma</option>
              <option value="cividis">Cividis</option>
              <option value="turbo">Turbo</option>
            </select>
          </>
        )}
        {colorMode === 'star' && (
          <label>
            Wedges
            <select value={starCount} onChange={(e) => setStarCount(Number(e.target.value))}>
              {[4, 5, 6, 8].map((n) => (
                <option key={n} value={Math.min(n, summary.channels.length)}>
                  Top {Math.min(n, summary.channels.length)}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="row" style={{ gap: 4, marginLeft: 'auto' }}>
          <button type="button" className="btn xs" onClick={() => setZoom((z) => Math.min(4, z * 1.25))}>
            +
          </button>
          <button type="button" className="btn xs" onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))}>
            −
          </button>
          <button
            type="button"
            className="btn xs"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="hd-canvas-tall" style={{ height: 320 }}>
        <canvas
          ref={canvasRef}
          aria-label="Interactive FlowSOM Minimum Spanning Tree"
          style={{ cursor: dragRef.current.dragging ? 'grabbing' : 'grab' }}
          onMouseDown={(e) => {
            dragRef.current = {
              dragging: true,
              moved: false,
              startX: e.clientX,
              startY: e.clientY,
              origX: pan.x,
              origY: pan.y,
            };
          }}
          onMouseMove={(e) => {
            if (dragRef.current.dragging) {
              const dx = e.clientX - dragRef.current.startX;
              const dy = e.clientY - dragRef.current.startY;
              if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragRef.current.moved = true;
              setPan({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
            } else {
              setHoverNode(hitNode(e.clientX, e.clientY, e.currentTarget));
            }
          }}
          onMouseUp={(e) => {
            const wasClick = dragRef.current.dragging && !dragRef.current.moved;
            dragRef.current.dragging = false;
            if (wasClick) {
              const hit = hitNode(e.clientX, e.clientY, e.currentTarget);
              setSelectedNode(hit);
            }
          }}
          onMouseLeave={() => {
            dragRef.current.dragging = false;
            setHoverNode(null);
          }}
          onWheel={(e) => {
            e.preventDefault();
            setZoom((z) => Math.max(0.5, Math.min(4, z * (e.deltaY < 0 ? 1.12 : 0.89))));
          }}
        />
      </div>

      <div className="hd-inspector-bar">
        {inspectIdx !== null ? (() => {
          const nodeId = inspectIdx + 1;
          const mc = summary.nodeMetacluster[inspectIdx] ?? 1;
          const cnt = summary.nodeCounts[inspectIdx] ?? 0;
          const pct = totalEvents > 0 ? (cnt / totalEvents) * 100 : 0;
          return (
            <>
              <span className="num">
                <span className="hd-swatch" style={{ background: clusterColor(mc), marginRight: 5 }} />
                <strong>SOM Node #{nodeId}</strong> · Metacluster {mc} · {cnt.toLocaleString('en-US')} events ({pct.toFixed(2)}%)
              </span>
              <div className="row" style={{ gap: 5 }}>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => onCreateGate(defId, mc, `Metacluster ${mc}`)}
                >
                  + Gate Metacluster {mc}
                </button>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => onCreateGate(defId, nodeId, `FlowSOM Node ${nodeId}`, summary.nodeChannel)}
                >
                  + Gate Node {nodeId}
                </button>
              </div>
            </>
          );
        })() : (
          <span className="muted">Drag to pan, scroll to zoom, click any SOM node to inspect or gate.</span>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 3. DERIVED-PARAMETER 2D SCATTER EXPLORER (COLOR BY CLUSTER/SAMPLE/MARKER + OVERLAYS)
// ============================================================================

export function DerivedScatterExplorer({
  ws,
  sampleId,
  popId,
  highDimRuns,
  onCreateGateForCategory,
}: {
  ws: Workspace;
  sampleId: string;
  popId: string;
  highDimRuns: HighDimDerived[];
  onCreateGateForCategory: (channelName: string, value: number, label: string) => void;
}) {
  const sample = ws.samples.find((s) => s.id === sampleId);

  const allChannels = useMemo(() => {
    if (!sample) return [];
    const base = sample.channels.map((c) => c.name);
    const derived = (ws.derived ?? [])
      .filter((d) => !d.samples || d.samples.includes(sample.id))
      .flatMap((d) => d.outputs.map((o) => o.name));
    return [...new Set([...derived, ...base])];
  }, [sample, ws.derived]);

  const categoricalChannels = useMemo(() => {
    const out: string[] = [];
    for (const d of highDimRuns) {
      if (d.samples && !d.samples.includes(sampleId)) continue;
      for (const o of d.outputs) {
        if (o.categorical && !o.name.endsWith('_inferred')) out.push(o.name);
      }
    }
    if (allChannels.includes('sample_id')) out.push('sample_id');
    if (allChannels.includes('group_id')) out.push('group_id');
    return [...new Set(out)];
  }, [highDimRuns, sampleId, allChannels]);

  const inferredChannels = useMemo(() => {
    const out: string[] = [];
    for (const d of highDimRuns) {
      if (d.samples && !d.samples.includes(sampleId)) continue;
      if (d.inferredChannel) out.push(d.inferredChannel);
    }
    return [...new Set(out)];
  }, [highDimRuns, sampleId]);

  // Auto-pick best default X/Y channels (prefer UMAP1/2 -> tSNE1/2 -> PC1/2 -> first two)
  const defaultXY = useMemo((): [string, string] => {
    for (const pair of [
      ['UMAP1', 'UMAP2'],
      ['tSNE1', 'tSNE2'],
      ['PC1', 'PC2'],
    ]) {
      if (allChannels.includes(pair[0]) && allChannels.includes(pair[1])) return [pair[0], pair[1]];
    }
    return [allChannels[0] ?? '', allChannels[1] ?? allChannels[0] ?? ''];
  }, [allChannels]);

  const [xChan, setXChan] = useState<string>(defaultXY[0]);
  const [yChan, setYChan] = useState<string>(defaultXY[1]);
  const [colorBy, setColorBy] = useState<'density' | 'cluster' | 'sample' | 'marker' | 'inferred'>(() =>
    categoricalChannels.some((c) => c !== 'sample_id' && c !== 'group_id') ? 'cluster' : 'density',
  );
  const [clusterChan, setClusterChan] = useState<string>(() =>
    categoricalChannels.find((c) => c !== 'sample_id' && c !== 'group_id') ?? categoricalChannels[0] ?? '',
  );
  const [markerChan, setMarkerChan] = useState<string>(() => sample?.channels[0]?.name ?? allChannels[0] ?? '');
  const [cmap, setCmap] = useState<string>('viridis');
  const [showContours, setShowContours] = useState<boolean>(false);
  const [showLabels, setShowLabels] = useState<boolean>(true);
  const [ptSize, setPtSize] = useState<number>(2);
  const [hiddenCats, setHiddenCats] = useState<Set<number>>(new Set());
  const [selectedCat, setSelectedCat] = useState<number | null>(null);

  useEffect(() => {
    if (!allChannels.includes(xChan)) setXChan(defaultXY[0]);
    if (!allChannels.includes(yChan)) setYChan(defaultXY[1]);
  }, [allChannels, xChan, yChan, defaultXY]);

  useEffect(() => {
    if (!categoricalChannels.includes(clusterChan)) {
      setClusterChan(categoricalChannels.find((c) => c !== 'sample_id' && c !== 'group_id') ?? categoricalChannels[0] ?? '');
    }
    setHiddenCats(new Set());
    setSelectedCat(null);
  }, [categoricalChannels, clusterChan]);

  const hasSampleId = allChannels.includes('sample_id');
  const activeCatChan = colorBy === 'sample' ? 'sample_id' : clusterChan;

  // Gather active events & categories for chips/overlays
  const plotData = useMemo(() => {
    if (!sample || !xChan || !yChan) return null;
    const rawX = engine.raw(ws, sampleId, xChan);
    const rawY = engine.raw(ws, sampleId, yChan);
    if (!rawX || !rawY) return null;
    const indices = engine.population(ws, sampleId, popId);
    const n = indices.length;
    if (n === 0) return null;

    const rawCat =
      (colorBy === 'cluster' || colorBy === 'sample') && activeCatChan
        ? engine.raw(ws, sampleId, activeCatChan)
        : null;
    const rawMarker = colorBy === 'marker' && markerChan ? engine.raw(ws, sampleId, markerChan) : null;
    const rawInf = colorBy === 'inferred' && inferredChannels[0] ? engine.raw(ws, sampleId, inferredChannels[0]) : null;

    const markerPrepared = rawMarker ? prepareColorChannel(ws, sampleId, markerChan, rawMarker, indices) : null;

    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    const catCounts = new Map<number, number>();
    const catSumX = new Map<number, number>();
    const catSumY = new Map<number, number>();

    for (let i = 0; i < n; i++) {
      const ei = indices[i];
      const x = rawX[ei];
      const y = rawY[ei];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (rawCat) {
        const v = rawCat[ei];
        if (Number.isFinite(v)) {
          const cid = Math.round(v);
          catCounts.set(cid, (catCounts.get(cid) ?? 0) + 1);
          catSumX.set(cid, (catSumX.get(cid) ?? 0) + x);
          catSumY.set(cid, (catSumY.get(cid) ?? 0) + y);
        }
      }
    }

    const categories = [...catCounts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([id, count]) => ({
        id,
        count,
        label:
          colorBy === 'sample' && sample.concat?.sourceSampleNames?.[id - 1]
            ? sample.concat.sourceSampleNames[id - 1]
            : `${activeCatChan.replace(/_(?:metacluster|cluster)$/, '')} ${id}`,
        cx: (catSumX.get(id) ?? 0) / Math.max(1, count),
        cy: (catSumY.get(id) ?? 0) / Math.max(1, count),
      }));

    return {
      indices,
      rawX,
      rawY,
      rawCat,
      rawInf,
      markerPrepared,
      minX: Number.isFinite(minX) ? minX : -1,
      maxX: Number.isFinite(maxX) && maxX > minX ? maxX : 1,
      minY: Number.isFinite(minY) ? minY : -1,
      maxY: Number.isFinite(maxY) && maxY > minY ? maxY : 1,
      categories,
    };
  }, [ws, sample, sampleId, popId, xChan, yChan, colorBy, activeCatChan, markerChan, inferredChannels]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mapRef = useRef<{ padL: number; padT: number; pw: number; ph: number; minX: number; maxX: number; minY: number; maxY: number }>({
    padL: 42,
    padT: 18,
    pw: 200,
    ph: 200,
    minX: -1,
    maxX: 1,
    minY: -1,
    maxY: 1,
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !plotData) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width));
    const h = Math.max(280, Math.round(rect.height));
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
    const padR = colorBy === 'marker' ? 56 : 16;
    const padT = 16;
    const padB = 34;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    const spanX = Math.max(1e-6, plotData.maxX - plotData.minX);
    const spanY = Math.max(1e-6, plotData.maxY - plotData.minY);
    const minX = plotData.minX - spanX * 0.04;
    const maxX = plotData.maxX + spanX * 0.04;
    const minY = plotData.minY - spanY * 0.04;
    const maxY = plotData.maxY + spanY * 0.04;
    mapRef.current = { padL, padT, pw, ph, minX, maxX, minY, maxY };

    const sx = (v: number) => padL + ((v - minX) / (maxX - minX)) * pw;
    const sy = (v: number) => padT + (1 - (v - minY) / (maxY - minY)) * ph;

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, pw, ph);

    const { indices, rawX, rawY, rawCat, rawInf, markerPrepared } = plotData;
    const n = indices.length;
    const step = Math.max(1, Math.floor(n / 35000));
    const lut = colormapLUT(cmap);

    // Optional density grid (used for 'density' mode or contour overlay)
    const G = 64;
    let densGrid: Float32Array | null = null;
    let maxDens = 1;
    if (colorBy === 'density' || showContours) {
      densGrid = new Float32Array(G * G);
      for (let i = 0; i < n; i += step) {
        const ei = indices[i];
        const x = rawX[ei];
        const y = rawY[ei];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (rawCat && hiddenCats.has(Math.round(rawCat[ei]))) continue;
        const gx = Math.min(G - 1, Math.max(0, Math.floor(((x - minX) / (maxX - minX)) * G)));
        const gy = Math.min(G - 1, Math.max(0, Math.floor(((y - minY) / (maxY - minY)) * G)));
        densGrid[gy * G + gx] += 1;
      }
      // 3×3 box blur for smooth density contours
      const smooth = new Float32Array(G * G);
      for (let gy = 0; gy < G; gy++) {
        for (let gx = 0; gx < G; gx++) {
          let sum = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = gy + dy;
            if (ny < 0 || ny >= G) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = gx + dx;
              if (nx < 0 || nx >= G) continue;
              sum += densGrid[ny * G + nx];
              cnt++;
            }
          }
          const v = sum / cnt;
          smooth[gy * G + gx] = v;
          if (v > maxDens) maxDens = v;
        }
      }
      densGrid = smooth;
    }

    const half = ptSize * 0.5;
    for (let i = 0; i < n; i += step) {
      const ei = indices[i];
      const x = rawX[ei];
      const y = rawY[ei];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

      if ((colorBy === 'cluster' || colorBy === 'sample') && rawCat) {
        const cid = Math.round(rawCat[ei]);
        if (!Number.isFinite(cid) || hiddenCats.has(cid)) continue;
        const dim = selectedCat !== null && cid !== selectedCat;
        ctx.fillStyle = clusterColor(cid);
        ctx.globalAlpha = dim ? 0.08 : 0.62;
      } else if (colorBy === 'marker' && markerPrepared) {
        const mv = markerPrepared.vals[i];
        if (!Number.isFinite(mv)) continue;
        const t = Math.max(0, Math.min(1, (mv - markerPrepared.lo) / Math.max(1e-6, markerPrepared.hi - markerPrepared.lo)));
        const idx = Math.round(t * 255) * 3;
        ctx.fillStyle = `rgb(${lut[idx]},${lut[idx + 1]},${lut[idx + 2]})`;
        ctx.globalAlpha = 0.72;
      } else if (colorBy === 'inferred' && rawInf) {
        ctx.fillStyle = rawInf[ei] >= 0.5 ? '#d97706' : accent;
        ctx.globalAlpha = 0.55;
      } else if (densGrid) {
        const gx = Math.min(G - 1, Math.max(0, Math.floor(((x - minX) / (maxX - minX)) * G)));
        const gy = Math.min(G - 1, Math.max(0, Math.floor(((y - minY) / (maxY - minY)) * G)));
        const t = Math.sqrt(densGrid[gy * G + gx] / maxDens);
        const idx = Math.min(255, Math.round(t * 255)) * 3;
        ctx.fillStyle = `rgb(${lut[idx]},${lut[idx + 1]},${lut[idx + 2]})`;
        ctx.globalAlpha = 0.75;
      } else {
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.45;
      }
      ctx.fillRect(sx(x) - half, sy(y) - half, ptSize, ptSize);
    }
    ctx.globalAlpha = 1;

    // Optional density contour overlay (isocontours at 15%, 35%, 60%, 82% of peak density)
    if (showContours && densGrid) {
      ctx.save();
      ctx.strokeStyle = fg;
      ctx.lineWidth = 0.9;
      ctx.globalAlpha = 0.42;
      const cellPxX = pw / (G - 1);
      const cellPxY = ph / (G - 1);
      for (const frac of [0.15, 0.35, 0.6, 0.82]) {
        const level = maxDens * frac;
        ctx.beginPath();
        for (let gy = 0; gy < G - 1; gy++) {
          for (let gx = 0; gx < G - 1; gx++) {
            const v00 = densGrid[gy * G + gx];
            const v10 = densGrid[gy * G + gx + 1];
            const v01 = densGrid[(gy + 1) * G + gx];
            const v11 = densGrid[(gy + 1) * G + gx + 1];
            const pts: [number, number][] = [];
            const interp = (a: number, b: number) => (level - a) / (b - a);
            if ((v00 < level) !== (v10 < level)) pts.push([gx + interp(v00, v10), gy]);
            if ((v10 < level) !== (v11 < level)) pts.push([gx + 1, gy + interp(v10, v11)]);
            if ((v01 < level) !== (v11 < level)) pts.push([gx + interp(v01, v11), gy + 1]);
            if ((v00 < level) !== (v01 < level)) pts.push([gx, gy + interp(v00, v01)]);
            if (pts.length >= 2) {
              ctx.moveTo(padL + pts[0][0] * cellPxX, padT + ph - pts[0][1] * cellPxY);
              ctx.lineTo(padL + pts[1][0] * cellPxX, padT + ph - pts[1][1] * cellPxY);
            }
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // Cluster / sample centroid labels
    if (showLabels && (colorBy === 'cluster' || colorBy === 'sample') && plotData.categories.length <= 40) {
      ctx.font = '600 10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const cat of plotData.categories) {
        if (hiddenCats.has(cat.id)) continue;
        const cx = sx(cat.cx);
        const cy = sy(cat.cy);
        const txt = String(cat.id);
        const tw = Math.max(14, ctx.measureText(txt).width + 6);
        ctx.fillStyle = selectedCat === cat.id ? clusterColor(cat.id) : 'rgba(255,255,255,0.84)';
        ctx.strokeStyle = clusterColor(cat.id);
        ctx.lineWidth = 1.2;
        ctx.fillRect(cx - tw / 2, cy - 7.5, tw, 15);
        ctx.strokeRect(cx - tw / 2, cy - 7.5, tw, 15);
        ctx.fillStyle = selectedCat === cat.id ? '#fff' : '#111827';
        ctx.fillText(txt, cx, cy + 0.5);
      }
    }

    // Right colorbar for marker expression mode
    if (colorBy === 'marker' && markerPrepared) {
      const cbX = padL + pw + 10;
      const cbW = 10;
      for (let py = 0; py < ph; py++) {
        const t = 1 - py / Math.max(1, ph - 1);
        ctx.fillStyle = colormapColor(cmap, t);
        ctx.fillRect(cbX, padT + py, cbW, 1.5);
      }
      ctx.strokeStyle = line;
      ctx.strokeRect(cbX, padT, cbW, ph);
      ctx.fillStyle = muted;
      ctx.font = '9px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('High', cbX + cbW + 3, padT);
      ctx.textBaseline = 'bottom';
      ctx.fillText('Low', cbX + cbW + 3, padT + ph);
    }

    // Axis titles
    ctx.fillStyle = muted;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(channelDisplayName(ws, xChan, 'both'), padL + pw / 2, padT + ph + 10);
    ctx.save();
    ctx.translate(12, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(channelDisplayName(ws, yChan, 'both'), 0, 0);
    ctx.restore();
  }, [ws, plotData, xChan, yChan, colorBy, cmap, showContours, showLabels, ptSize, hiddenCats, selectedCat]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!plotData || (colorBy !== 'cluster' && colorBy !== 'sample') || plotData.categories.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const M = mapRef.current;
    if (px < M.padL || px > M.padL + M.pw || py < M.padT || py > M.padT + M.ph) return;
    const vx = M.minX + ((px - M.padL) / M.pw) * (M.maxX - M.minX);
    const vy = M.minY + (1 - (py - M.padT) / M.ph) * (M.maxY - M.minY);
    const spanX = M.maxX - M.minX;
    const spanY = M.maxY - M.minY;

    let bestId: number | null = null;
    let bestD = Infinity;
    for (const cat of plotData.categories) {
      if (hiddenCats.has(cat.id)) continue;
      const d = Math.hypot((cat.cx - vx) / spanX, (cat.cy - vy) / spanY);
      if (d < bestD) {
        bestD = d;
        bestId = cat.id;
      }
    }
    setSelectedCat((prev) => (prev === bestId ? null : bestId));
  };

  const toggleCategory = (id: number) => {
    setHiddenCats((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedCatObj = plotData?.categories.find((c) => c.id === selectedCat) ?? null;

  return (
    <div>
      <div className="hd-toolbar">
        <label>
          X
          <select value={xChan} onChange={(e) => setXChan(e.target.value)}>
            {allChannels.map((ch) => (
              <option key={ch} value={ch}>
                {ch}
              </option>
            ))}
          </select>
        </label>
        <label>
          Y
          <select value={yChan} onChange={(e) => setYChan(e.target.value)}>
            {allChannels.map((ch) => (
              <option key={ch} value={ch}>
                {ch}
              </option>
            ))}
          </select>
        </label>
        <label>
          Color by
          <select
            value={colorBy}
            onChange={(e) => setColorBy(e.target.value as 'density' | 'cluster' | 'sample' | 'marker' | 'inferred')}
          >
            <option value="density">Density</option>
            {categoricalChannels.length > 0 && <option value="cluster">Cluster channel</option>}
            {hasSampleId && <option value="sample">Sample overlay</option>}
            <option value="marker">Marker expression</option>
            {inferredChannels.length > 0 && <option value="inferred">Computed vs Inferred</option>}
          </select>
        </label>
        {colorBy === 'cluster' && categoricalChannels.length > 0 && (
          <select value={clusterChan} onChange={(e) => setClusterChan(e.target.value)}>
            {categoricalChannels.map((ch) => (
              <option key={ch} value={ch}>
                {ch}
              </option>
            ))}
          </select>
        )}
        {colorBy === 'marker' && (
          <select value={markerChan} onChange={(e) => setMarkerChan(e.target.value)}>
            {allChannels.map((ch) => (
              <option key={ch} value={ch}>
                {channelDisplayName(ws, ch, 'both')}
              </option>
            ))}
          </select>
        )}
        {(colorBy === 'density' || colorBy === 'marker') && (
          <select value={cmap} onChange={(e) => setCmap(e.target.value)}>
            <option value="viridis">Viridis</option>
            <option value="plasma">Plasma</option>
            <option value="turbo">Turbo</option>
            <option value="cividis">Cividis</option>
            <option value="magma">Magma</option>
            <option value="flowjo">Pseudocolor</option>
          </select>
        )}
        <label style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={showContours} onChange={(e) => setShowContours(e.target.checked)} />
          Contours
        </label>
        {(colorBy === 'cluster' || colorBy === 'sample') && (
          <label style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={showLabels} onChange={(e) => setShowLabels(e.target.checked)} />
            Labels
          </label>
        )}
        <label>
          Pt
          <select value={ptSize} onChange={(e) => setPtSize(Number(e.target.value))}>
            <option value={1.5}>1.5</option>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </label>
        <button
          type="button"
          className="btn xs"
          style={{ marginLeft: 'auto' }}
          onClick={() => addHighDimPlotToSheet(xChan, yChan, popId, sampleId)}
        >
          Add to Sheet
        </button>
      </div>

      <div className="hd-canvas-tall" style={{ height: 340 }}>
        <canvas
          ref={canvasRef}
          aria-label="Derived parameter 2D scatter explorer"
          style={{ cursor: colorBy === 'cluster' || colorBy === 'sample' ? 'pointer' : 'default' }}
          onClick={handleCanvasClick}
        />
      </div>

      {/* Overlay filter chips for cluster or sample visibility */}
      {(colorBy === 'cluster' || colorBy === 'sample') && plotData && plotData.categories.length > 0 && (
        <div className="hd-chip-bar">
          {plotData.categories.slice(0, 30).map((cat) => {
            const off = hiddenCats.has(cat.id);
            const sel = selectedCat === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                className={`hd-chip${off ? ' off' : ''}${sel ? ' sel' : ''}`}
                title="Click to highlight; Shift+click to hide/show overlay"
                onClick={(e) => {
                  if (e.shiftKey) toggleCategory(cat.id);
                  else setSelectedCat((prev) => (prev === cat.id ? null : cat.id));
                }}
              >
                <span className="hd-swatch" style={{ background: clusterColor(cat.id) }} />
                {cat.label} ({cat.count.toLocaleString('en-US')})
              </button>
            );
          })}
          {hiddenCats.size > 0 && (
            <button type="button" className="btn xs" onClick={() => setHiddenCats(new Set())}>
              Show all
            </button>
          )}
        </div>
      )}

      {selectedCatObj && (colorBy === 'cluster' || colorBy === 'sample') && (
        <div className="hd-inspector-bar">
          <span className="num">
            <span className="hd-swatch" style={{ background: clusterColor(selectedCatObj.id), marginRight: 5 }} />
            Selected: <strong>{selectedCatObj.label}</strong> ({selectedCatObj.count.toLocaleString('en-US')} events)
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn xs" onClick={() => toggleCategory(selectedCatObj.id)}>
              {hiddenCats.has(selectedCatObj.id) ? 'Show overlay' : 'Hide overlay'}
            </button>
            <button
              type="button"
              className="btn xs primary"
              onClick={() => onCreateGateForCategory(activeCatChan, selectedCatObj.id, selectedCatObj.label)}
            >
              + Gate {selectedCatObj.label}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. ZERO-DEPENDENCY INTERACTIVE CANVAS 3D SCATTER
// ============================================================================

export function Scatter3dCanvas({
  ws,
  sampleId,
  popId,
  highDimRuns,
}: {
  ws: Workspace;
  sampleId: string;
  popId: string;
  highDimRuns: HighDimDerived[];
}) {
  const sample = ws.samples.find((s) => s.id === sampleId);
  const allChannels = useMemo(() => {
    if (!sample) return [];
    const base = sample.channels.map((c) => c.name);
    const derived = (ws.derived ?? [])
      .filter((d) => !d.samples || d.samples.includes(sample.id))
      .flatMap((d) => d.outputs.map((o) => o.name));
    return [...new Set([...derived, ...base])];
  }, [sample, ws.derived]);

  const categoricalChannels = useMemo(() => {
    const out: string[] = [];
    for (const d of highDimRuns) {
      if (d.samples && !d.samples.includes(sampleId)) continue;
      for (const o of d.outputs) {
        if (o.categorical && !o.name.endsWith('_inferred')) out.push(o.name);
      }
    }
    if (allChannels.includes('sample_id')) out.push('sample_id');
    return [...new Set(out)];
  }, [highDimRuns, sampleId, allChannels]);

  const defaultXYZ = useMemo((): [string, string, string] => {
    for (const triple of [
      ['UMAP1', 'UMAP2', 'UMAP3'],
      ['tSNE1', 'tSNE2', 'tSNE3'],
      ['PC1', 'PC2', 'PC3'],
    ]) {
      if (triple.every((c) => allChannels.includes(c))) return [triple[0], triple[1], triple[2]];
    }
    return [allChannels[0] ?? '', allChannels[1] ?? allChannels[0] ?? '', allChannels[2] ?? allChannels[0] ?? ''];
  }, [allChannels]);

  const [xChan, setXChan] = useState<string>(defaultXYZ[0]);
  const [yChan, setYChan] = useState<string>(defaultXYZ[1]);
  const [zChan, setZChan] = useState<string>(defaultXYZ[2]);
  const [colorBy, setColorBy] = useState<'cluster' | 'marker' | 'single'>(() =>
    categoricalChannels.length > 0 ? 'cluster' : 'marker',
  );
  const [clusterChan, setClusterChan] = useState<string>(() => categoricalChannels[0] ?? '');
  const [markerChan, setMarkerChan] = useState<string>(() => sample?.channels[0]?.name ?? allChannels[0] ?? '');
  const [cmap, setCmap] = useState<string>('viridis');
  const [yaw, setYaw] = useState<number>(0.68);
  const [pitch, setPitch] = useState<number>(0.42);
  const [zoom, setZoom] = useState<number>(1.0);
  const [autoSpin, setAutoSpin] = useState<boolean>(false);

  useEffect(() => {
    if (!allChannels.includes(xChan)) setXChan(defaultXYZ[0]);
    if (!allChannels.includes(yChan)) setYChan(defaultXYZ[1]);
    if (!allChannels.includes(zChan)) setZChan(defaultXYZ[2]);
  }, [allChannels, xChan, yChan, zChan, defaultXYZ]);

  useEffect(() => {
    if (!categoricalChannels.includes(clusterChan)) setClusterChan(categoricalChannels[0] ?? '');
  }, [categoricalChannels, clusterChan]);

  useEffect(() => {
    if (!autoSpin) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      setYaw((y) => y + dt * 0.45);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [autoSpin]);

  // Subsample & normalize coordinates into [-1, 1]^3 once per channel change
  const cloud = useMemo(() => {
    if (!sample || !xChan || !yChan || !zChan) return null;
    const rx = engine.raw(ws, sampleId, xChan);
    const ry = engine.raw(ws, sampleId, yChan);
    const rz = engine.raw(ws, sampleId, zChan);
    if (!rx || !ry || !rz) return null;
    const indices = engine.population(ws, sampleId, popId);
    const n = indices.length;
    if (n === 0) return null;

    const rawCat = colorBy === 'cluster' && clusterChan ? engine.raw(ws, sampleId, clusterChan) : null;
    const rawMark = colorBy === 'marker' && markerChan ? engine.raw(ws, sampleId, markerChan) : null;
    const markerPrep = rawMark ? prepareColorChannel(ws, sampleId, markerChan, rawMark, indices) : null;

    const maxPts = 12000;
    const step = Math.max(1, Math.floor(n / maxPts));
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    const cols: string[] = [];
    const lut = colormapLUT(cmap);

    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    for (let i = 0; i < n; i += step) {
      const ei = indices[i];
      const vx = rx[ei];
      const vy = ry[ei];
      const vz = rz[ei];
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) continue;
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
      if (vz < minZ) minZ = vz;
      if (vz > maxZ) maxZ = vz;
      xs.push(vx);
      ys.push(vy);
      zs.push(vz);
      if (rawCat) {
        cols.push(clusterColor(Math.round(rawCat[ei])));
      } else if (markerPrep) {
        const mv = markerPrep.vals[i];
        const t = Number.isFinite(mv)
          ? Math.max(0, Math.min(1, (mv - markerPrep.lo) / Math.max(1e-6, markerPrep.hi - markerPrep.lo)))
          : 0;
        const idx = Math.round(t * 255) * 3;
        cols.push(`rgb(${lut[idx]},${lut[idx + 1]},${lut[idx + 2]})`);
      } else {
        cols.push('#2563eb');
      }
    }
    const m = xs.length;
    const nx = new Float32Array(m);
    const ny = new Float32Array(m);
    const nz = new Float32Array(m);
    const sX = Math.max(1e-6, maxX - minX);
    const sY = Math.max(1e-6, maxY - minY);
    const sZ = Math.max(1e-6, maxZ - minZ);
    for (let i = 0; i < m; i++) {
      nx[i] = ((xs[i] - minX) / sX) * 2 - 1;
      ny[i] = ((ys[i] - minY) / sY) * 2 - 1;
      nz[i] = ((zs[i] - minZ) / sZ) * 2 - 1;
    }
    return { nx, ny, nz, cols, count: m };
  }, [ws, sample, sampleId, popId, xChan, yChan, zChan, colorBy, clusterChan, markerChan, cmap]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ active: boolean; x: number; y: number; yaw0: number; pitch0: number }>({
    active: false,
    x: 0,
    y: 0,
    yaw0: 0,
    pitch0: 0,
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !cloud) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width));
    const h = Math.max(280, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';

    ctx.clearRect(0, 0, w, h);

    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const camDist = 3.6;
    const f = Math.min(w, h) * 0.42 * zoom * 2.2;
    const cx = w * 0.5;
    const cY = h * 0.52;

    const proj = (x: number, y: number, z: number): [number, number, number] => {
      // Rotate around Y (yaw), then around X (pitch)
      const rx = x * cy + z * sy;
      const rz0 = -x * sy + z * cy;
      const ry = y * cp - rz0 * sp;
      const rz = y * sp + rz0 * cp;
      const depth = camDist - rz;
      const s = f / Math.max(0.5, depth);
      return [cx + rx * s, cY - ry * s, rz];
    };

    // Draw 3D wireframe bounding cube [-1, 1]^3
    const corners: [number, number, number][] = [
      [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    ];
    const pCorners = corners.map((c) => proj(c[0], c[1], c[2]));
    const cubeEdges: [number, number][] = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ];
    ctx.strokeStyle = line;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (const [a, b] of cubeEdges) {
      ctx.moveTo(pCorners[a][0], pCorners[a][1]);
      ctx.lineTo(pCorners[b][0], pCorners[b][1]);
    }
    ctx.stroke();

    // Principal colored axis edges from (-1,-1,-1)
    const drawAxis = (to: [number, number, number], col: string, label: string) => {
      const p0 = proj(-1, -1, -1);
      const p1 = proj(to[0], to[1], to[2]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();
      ctx.fillStyle = fg;
      ctx.font = '600 10.5px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, p1[0] + (p1[0] - p0[0]) * 0.08, p1[1] + (p1[1] - p0[1]) * 0.08);
    };
    drawAxis([1.05, -1, -1], '#dc2626', xChan);
    drawAxis([-1, 1.05, -1], '#16a34a', yChan);
    drawAxis([-1, -1, 1.05], '#2563eb', zChan);

    // Project & depth-sort all points (back-to-front painter's algorithm)
    const m = cloud.count;
    const sxArr = new Float32Array(m);
    const syArr = new Float32Array(m);
    const depthArr = new Float32Array(m);
    const order = new Int32Array(m);
    for (let i = 0; i < m; i++) {
      const [px, py, pz] = proj(cloud.nx[i], cloud.ny[i], cloud.nz[i]);
      sxArr[i] = px;
      syArr[i] = py;
      depthArr[i] = pz;
      order[i] = i;
    }
    order.sort((a, b) => depthArr[a] - depthArr[b]);

    for (let k = 0; k < m; k++) {
      const i = order[k];
      const depthNorm = Math.max(0, Math.min(1, (depthArr[i] + 1.6) / 3.2));
      const sz = 1.4 + depthNorm * 1.4;
      ctx.globalAlpha = 0.25 + depthNorm * 0.65;
      ctx.fillStyle = cloud.cols[i];
      ctx.fillRect(sxArr[i] - sz * 0.5, syArr[i] - sz * 0.5, sz, sz);
    }
    ctx.globalAlpha = 1;

    // Subtle status hint top-left
    ctx.fillStyle = muted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${m.toLocaleString('en-US')} pts · drag to orbit · scroll to zoom`, 10, 8);
  }, [cloud, yaw, pitch, zoom, xChan, yChan, zChan]);

  return (
    <div>
      <div className="hd-toolbar">
        <label>
          X
          <select value={xChan} onChange={(e) => setXChan(e.target.value)}>
            {allChannels.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          Y
          <select value={yChan} onChange={(e) => setYChan(e.target.value)}>
            {allChannels.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          Z
          <select value={zChan} onChange={(e) => setZChan(e.target.value)}>
            {allChannels.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          Color
          <select value={colorBy} onChange={(e) => setColorBy(e.target.value as 'cluster' | 'marker' | 'single')}>
            {categoricalChannels.length > 0 && <option value="cluster">Cluster</option>}
            <option value="marker">Marker</option>
            <option value="single">Accent</option>
          </select>
        </label>
        {colorBy === 'cluster' && categoricalChannels.length > 0 && (
          <select value={clusterChan} onChange={(e) => setClusterChan(e.target.value)}>
            {categoricalChannels.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        {colorBy === 'marker' && (
          <>
            <select value={markerChan} onChange={(e) => setMarkerChan(e.target.value)}>
              {allChannels.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select value={cmap} onChange={(e) => setCmap(e.target.value)}>
              <option value="viridis">Viridis</option>
              <option value="plasma">Plasma</option>
              <option value="turbo">Turbo</option>
              <option value="cividis">Cividis</option>
            </select>
          </>
        )}
        <div className="row" style={{ gap: 4, marginLeft: 'auto' }}>
          <button type="button" className="btn xs" onClick={() => { setYaw(0.68); setPitch(0.42); setZoom(1); }}>
            ISO
          </button>
          <button type="button" className="btn xs" onClick={() => { setYaw(0); setPitch(0); }}>
            XY
          </button>
          <button type="button" className="btn xs" onClick={() => { setYaw(0); setPitch(Math.PI / 2); }}>
            XZ
          </button>
          <button type="button" className="btn xs" onClick={() => { setYaw(-Math.PI / 2); setPitch(0); }}>
            YZ
          </button>
          <button
            type="button"
            className={`btn xs${autoSpin ? ' primary' : ''}`}
            onClick={() => setAutoSpin((s) => !s)}
          >
            {autoSpin ? 'Stop' : 'Spin'}
          </button>
        </div>
      </div>

      <div className="hd-canvas-tall" style={{ height: 340 }}>
        <canvas
          ref={canvasRef}
          aria-label="Interactive 3D Scatter Plot"
          style={{ cursor: 'grab' }}
          onMouseDown={(e) => {
            setAutoSpin(false);
            dragRef.current = { active: true, x: e.clientX, y: e.clientY, yaw0: yaw, pitch0: pitch };
          }}
          onMouseMove={(e) => {
            if (!dragRef.current.active) return;
            const dx = e.clientX - dragRef.current.x;
            const dy = e.clientY - dragRef.current.y;
            setYaw(dragRef.current.yaw0 + dx * 0.008);
            setPitch(Math.max(-Math.PI * 0.49, Math.min(Math.PI * 0.49, dragRef.current.pitch0 + dy * 0.008)));
          }}
          onMouseUp={() => {
            dragRef.current.active = false;
          }}
          onMouseLeave={() => {
            dragRef.current.active = false;
          }}
          onWheel={(e) => {
            e.preventDefault();
            setZoom((z) => Math.max(0.45, Math.min(3.5, z * (e.deltaY < 0 ? 1.1 : 0.91))));
          }}
        />
      </div>
    </div>
  );
}

// ============================================================================
// 5. CLUSTER ABUNDANCE COMPARISON (MANN-WHITNEY U + BH FDR + VOLCANO + BARS)
// ============================================================================

function AbundanceStackedBarCanvas({
  sampleNames,
  clusters,
}: {
  sampleNames: string[];
  clusters: { id: number; label: string; perSamplePcts: number[] }[];
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width));
    const h = Math.max(200, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';

    ctx.clearRect(0, 0, w, h);
    const padL = 38;
    const padR = 12;
    const padT = 14;
    const padB = 56;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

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

    const S = sampleNames.length;
    if (S === 0) return;
    const slot = pw / S;
    const barW = Math.max(8, Math.min(44, slot * 0.66));

    for (let s = 0; s < S; s++) {
      const cx = padL + (s + 0.5) * slot;
      let acc = 0;
      for (const c of clusters) {
        const pct = Math.max(0, c.perSamplePcts[s] ?? 0);
        const yBot = padT + ph * (1 - acc / 100);
        acc += pct;
        const yTop = padT + ph * (1 - Math.min(100, acc) / 100);
        ctx.fillStyle = clusterColor(c.id);
        ctx.fillRect(cx - barW / 2, yTop, barW, Math.max(0.5, yBot - yTop));
      }
      ctx.strokeStyle = line;
      ctx.strokeRect(cx - barW / 2, padT, barW, ph);

      ctx.save();
      ctx.translate(cx, padT + ph + 6);
      ctx.rotate(-Math.PI / 5);
      ctx.fillStyle = fg;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const nm = sampleNames[s].length > 14 ? sampleNames[s].slice(0, 13) + '…' : sampleNames[s];
      ctx.fillText(nm, 0, 0);
      ctx.restore();
    }
  }, [sampleNames, clusters]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label="Per-sample cluster composition stacked bar chart" />
    </div>
  );
}

function AbundanceVolcanoCanvas({
  rows,
  groupAName,
  groupBName,
}: {
  rows: ClusterAbundanceComparisonRow[];
  groupAName: string;
  groupBName: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width));
    const h = Math.max(200, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(canvas);
    const fg = style.getPropertyValue('--text').trim() || '#1f2937';
    const muted = style.getPropertyValue('--muted').trim() || '#6b7280';
    const line = style.getPropertyValue('--line').trim() || '#d1d5db';

    ctx.clearRect(0, 0, w, h);
    const padL = 42;
    const padR = 16;
    const padT = 18;
    const padB = 34;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, pw, ph);

    const maxAbsFc = Math.max(1.5, ...rows.map((r) => Math.abs(r.log2Fc))) * 1.15;
    const negLogs = rows.map((r) => -Math.log10(Math.max(1e-12, r.pValue)));
    const maxY = Math.max(2, ...negLogs) * 1.15;

    const sx = (fc: number) => padL + ((fc + maxAbsFc) / (2 * maxAbsFc)) * pw;
    const sy = (nl: number) => padT + (1 - nl / maxY) * ph;

    // Reference lines: log2FC = 0 and p = 0.05
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = line;
    ctx.beginPath();
    ctx.moveTo(sx(0), padT);
    ctx.lineTo(sx(0), padT + ph);
    const p05Y = sy(-Math.log10(0.05));
    if (p05Y >= padT && p05Y <= padT + ph) {
      ctx.moveTo(padL, p05Y);
      ctx.lineTo(padL + pw, p05Y);
    }
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = muted;
    ctx.font = '9.5px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    if (p05Y >= padT && p05Y <= padT + ph) ctx.fillText('p = 0.05', padL + pw - 3, p05Y - 2);

    // Points
    rows.forEach((r, idx) => {
      const x = sx(r.log2Fc);
      const y = sy(negLogs[idx]);
      const col = clusterColor(r.clusterId);
      ctx.fillStyle = col;
      ctx.globalAlpha = r.significant ? 1 : 0.65;
      ctx.beginPath();
      ctx.arc(x, y, r.significant ? 5.5 : 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      if (r.significant) {
        ctx.strokeStyle = fg;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
      ctx.fillStyle = fg;
      ctx.font = r.significant ? '600 10px system-ui, sans-serif' : '9.5px system-ui, sans-serif';
      ctx.textAlign = x > padL + pw * 0.78 ? 'right' : 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`C${r.clusterId}`, x + (x > padL + pw * 0.78 ? -7 : 7), y);
    });

    // Axes
    ctx.fillStyle = muted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`log₂ FC (${groupBName} / ${groupAName})`, padL + pw / 2, padT + ph + 10);
    ctx.save();
    ctx.translate(12, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('-log₁₀(p)', 0, 0);
    ctx.restore();
  }, [rows, groupAName, groupBName]);

  return (
    <div className="hd-canvas-wrap">
      <canvas ref={ref} aria-label="Cluster differential abundance volcano plot" />
    </div>
  );
}

export function ClusterAbundancePanel({
  ws,
  def,
  onCreateGate,
}: {
  ws: Workspace;
  def: HighDimDerived;
  onCreateGate: (defId: string, clusterId: number, label: string) => void;
}) {
  // Resolve per-sample cluster abundance either from concatenated summary OR across multi-sample pushed-back samples
  const sampleMatrix = useMemo(() => {
    const s = def.summary;
    if (!s || (s.kind !== 'flowsom' && s.kind !== 'phenograph' && s.kind !== 'kmeans')) return null;
    if (s.sampleNames && s.sampleNames.length >= 2 && s.clusters[0]?.perSamplePcts) {
      const concatSample = ws.samples.find((x) => x.id === def.samples?.[0]);
      const srcIds = concatSample?.concat?.sourceSampleIds ?? s.sampleNames.map((_, i) => `src_${i}`);
      return {
        sampleIds: srcIds,
        sampleNames: s.sampleNames,
        clusters: s.clusters.map((c) => ({
          id: c.id,
          label: c.label,
          perSamplePcts: c.perSamplePcts ?? [],
        })),
      };
    }

    // Multi-sample workspace fallback (if pushed back onto >= 2 loaded samples)
    const chanName = s.kind === 'flowsom' ? s.metaclusterChannel : s.clusterChannel;
    const loadedSids = (def.samples ?? []).filter((sid) => {
      const sample = ws.samples.find((x) => x.id === sid);
      return sample && !sample.concat && engine.raw(ws, sid, chanName);
    });
    if (loadedSids.length < 2) return null;

    const sampleNames = loadedSids.map((sid) => ws.samples.find((x) => x.id === sid)?.name ?? sid);
    const nC = s.clusters.length;
    const pctsByCluster: number[][] = Array.from({ length: nC }, () => new Array<number>(loadedSids.length).fill(0));
    loadedSids.forEach((sid, sIdx) => {
      const col = engine.raw(ws, sid, chanName);
      if (!col) return;
      const counts = new Int32Array(nC);
      let valid = 0;
      for (let i = 0; i < col.length; i++) {
        const c = Math.round(col[i]) - 1;
        if (c >= 0 && c < nC) {
          counts[c]++;
          valid++;
        }
      }
      if (valid > 0) {
        for (let c = 0; c < nC; c++) pctsByCluster[c][sIdx] = (counts[c] / valid) * 100;
      }
    });

    return {
      sampleIds: loadedSids,
      sampleNames,
      clusters: s.clusters.map((c, idx) => ({
        id: c.id,
        label: c.label,
        perSamplePcts: pctsByCluster[idx],
      })),
    };
  }, [ws, def]);

  // Group assignments: 'A' | 'B' | 'X' (excluded) per sample index
  const [assignments, setAssignments] = useState<('A' | 'B' | 'X')[]>([]);
  const [groupAName, setGroupAName] = useState<string>('Group A');
  const [groupBName, setGroupBName] = useState<string>('Group B');
  const [fdrAlpha, setFdrAlpha] = useState<number>(0.05);

  useEffect(() => {
    if (!sampleMatrix) {
      setAssignments([]);
      return;
    }
    const nS = sampleMatrix.sampleIds.length;
    // Try to seed from workspace groups first
    if (ws.groups.length >= 2) {
      const gA = new Set(ws.groups[0].sampleIds);
      const gB = new Set(ws.groups[1].sampleIds);
      const init = sampleMatrix.sampleIds.map((sid) => (gA.has(sid) ? 'A' : gB.has(sid) ? 'B' : 'X')) as (
        | 'A'
        | 'B'
        | 'X'
      )[];
      if (init.includes('A') && init.includes('B')) {
        setAssignments(init);
        setGroupAName(ws.groups[0].name);
        setGroupBName(ws.groups[1].name);
        return;
      }
    }
    // Otherwise default half-and-half split so user immediately sees the comparison & can adjust
    const mid = Math.max(1, Math.floor(nS / 2));
    setAssignments(Array.from({ length: nS }, (_, i) => (i < mid ? 'A' : 'B')));
    setGroupAName('Group A');
    setGroupBName('Group B');
  }, [sampleMatrix, ws.groups]);

  const groupAIdx = useMemo(
    () => assignments.map((a, i) => (a === 'A' ? i : -1)).filter((i) => i >= 0),
    [assignments],
  );
  const groupBIdx = useMemo(
    () => assignments.map((a, i) => (a === 'B' ? i : -1)).filter((i) => i >= 0),
    [assignments],
  );

  const comparison = useMemo(() => {
    if (!sampleMatrix || groupAIdx.length === 0 || groupBIdx.length === 0) return [];
    return compareClusterAbundance(sampleMatrix.clusters, groupAIdx, groupBIdx, fdrAlpha);
  }, [sampleMatrix, groupAIdx, groupBIdx, fdrAlpha]);

  if (!sampleMatrix) {
    return (
      <div className="muted" style={{ fontSize: 12, padding: '6px 2px' }}>
        Multi-sample abundance comparison requires clustering a <strong>Concatenated</strong> sample (2+ samples) or
        pushing cluster results back onto 2+ source samples.
      </div>
    );
  }

  return (
    <div>
      <div className="hd-plots-grid" style={{ marginBottom: 10 }}>
        <AbundanceStackedBarCanvas sampleNames={sampleMatrix.sampleNames} clusters={sampleMatrix.clusters} />
        <AbundanceVolcanoCanvas rows={comparison} groupAName={groupAName} groupBName={groupBName} />
      </div>

      {/* Group assignment controls */}
      <div className="hd-toolbar">
        <label>
          Group A
          <input
            type="text"
            value={groupAName}
            onChange={(e) => setGroupAName(e.target.value)}
            style={{ width: 92, fontSize: 11.5, padding: '2px 5px' }}
          />
        </label>
        <label>
          Group B
          <input
            type="text"
            value={groupBName}
            onChange={(e) => setGroupBName(e.target.value)}
            style={{ width: 92, fontSize: 11.5, padding: '2px 5px' }}
          />
        </label>
        <label>
          FDR α
          <select value={fdrAlpha} onChange={(e) => setFdrAlpha(Number(e.target.value))}>
            <option value={0.01}>0.01</option>
            <option value={0.05}>0.05</option>
            <option value={0.1}>0.10</option>
          </select>
        </label>
        <button
          type="button"
          className="btn xs"
          style={{ marginLeft: 'auto' }}
          disabled={comparison.length === 0}
          onClick={() =>
            downloadCsv(
              `cluster_abundance_${def.id}.csv`,
              formatAbundanceComparisonCsv(comparison, groupAName || 'GroupA', groupBName || 'GroupB'),
            )
          }
        >
          Export CSV
        </button>
      </div>

      <div
        style={{
          border: '1px solid var(--line)',
          borderRadius: 3,
          background: 'var(--bg)',
          maxHeight: 130,
          overflowY: 'auto',
          marginBottom: 8,
        }}
      >
        {sampleMatrix.sampleNames.map((nm, idx) => {
          const cur = assignments[idx] ?? 'X';
          return (
            <div key={idx} className="hd-grp-row">
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nm}</span>
              <div className="hd-grp-btns">
                <button
                  type="button"
                  className={`hd-grp-btn${cur === 'A' ? ' on-a' : ''}`}
                  onClick={() => setAssignments((prev) => prev.map((v, i) => (i === idx ? 'A' : v)))}
                >
                  A
                </button>
                <button
                  type="button"
                  className={`hd-grp-btn${cur === 'B' ? ' on-b' : ''}`}
                  onClick={() => setAssignments((prev) => prev.map((v, i) => (i === idx ? 'B' : v)))}
                >
                  B
                </button>
                <button
                  type="button"
                  className={`hd-grp-btn${cur === 'X' ? ' on-x' : ''}`}
                  onClick={() => setAssignments((prev) => prev.map((v, i) => (i === idx ? 'X' : v)))}
                >
                  Skip
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Mann-Whitney U + Benjamini-Hochberg FDR table */}
      {comparison.length === 0 ? (
        <div className="hd-warn">Assign at least one sample to Group A and one sample to Group B to compute Mann-Whitney U &amp; BH-FDR.</div>
      ) : (
        <div className="hd-table-wrap">
          <table className="hd-table">
            <thead>
              <tr>
                <th>Cluster</th>
                <th>{groupAName} %</th>
                <th>{groupBName} %</th>
                <th>Δ %</th>
                <th>log₂ FC</th>
                <th>U</th>
                <th>p-value</th>
                <th>BH FDR q</th>
                <th>Gate</th>
              </tr>
            </thead>
            <tbody>
              {comparison.map((r) => (
                <tr key={r.clusterId}>
                  <td>
                    <span className="hd-swatch" style={{ background: clusterColor(r.clusterId), marginRight: 6 }} />
                    {r.label}
                    {r.significant && <span className="hd-sig-mark"> *</span>}
                  </td>
                  <td>{r.meanA.toFixed(2)}%</td>
                  <td>{r.meanB.toFixed(2)}%</td>
                  <td>
                    {r.diffPct >= 0 ? '+' : ''}
                    {r.diffPct.toFixed(2)}%
                  </td>
                  <td>
                    {r.log2Fc >= 0 ? '+' : ''}
                    {r.log2Fc.toFixed(2)}
                  </td>
                  <td>{Number.isFinite(r.uStat) ? r.uStat.toFixed(1) : '—'}</td>
                  <td>{r.pValue < 0.001 ? r.pValue.toExponential(2) : r.pValue.toFixed(4)}</td>
                  <td className={r.significant ? 'hd-sig-mark' : ''}>
                    {r.qValue < 0.001 ? r.qValue.toExponential(2) : r.qValue.toFixed(4)}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => onCreateGate(def.id, r.clusterId, r.label)}
                    >
                      + Gate
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
