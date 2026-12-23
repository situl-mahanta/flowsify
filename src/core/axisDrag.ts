// SPDX-License-Identifier: AGPL-3.0-only
// Pure, side-effect-free display-coordinate math for drag-to-rescale axes
// (pan, cursor-anchored zoom, min/max edge handles, logicle W width drag).
import { makeScale, type BaseScaleDef, type ScaleDef } from './transforms';

export interface AxisDragState {
  /** Base scale definition (linear / log / logicle / arcsinh). */
  base: BaseScaleDef;
  /** Optional display-coordinate zoom window [u0, u1] used for logicle / arcsinh pan & zoom. */
  win?: [number, number];
}

export interface AxisLimits {
  /** Nominal channel lower limit in raw units (e.g. 0 or negative fluorescence floor). */
  min: number;
  /** Nominal channel upper limit in raw units (e.g. $PnR = 262144). */
  max: number;
}

export const ZOOM_SENSITIVITY = 0.0015;
export const ZOOM_MIN_FACTOR = 0.2;
export const ZOOM_MAX_FACTOR = 5.0;
export const LOG_MIN_SPAN_DECADES = 0.1;
export const LOGICLE_W_MAX = 2.0;
export const LIMIT_MARGIN_FRAC = 0.2;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function cleanBase(def: ScaleDef): { base: BaseScaleDef; win?: [number, number] } {
  if (def.type === 'window') return { base: def.base, win: [def.u0, def.u1] };
  return { base: def };
}

/** Current visible [a, b] coordinates in the axis's working display space u, plus limits and min span. */
function workingBounds(state: AxisDragState, limits: AxisLimits): { a: number; b: number; limLo: number; limHi: number; minSpan: number } {
  const { base, win } = state;
  const spanRaw = Math.max(1, Math.abs(limits.max - limits.min));
  if (base.type === 'linear') {
    const a = base.min;
    const b = base.max;
    const pad = LIMIT_MARGIN_FRAC * spanRaw;
    const limLo = limits.min - pad;
    const limHi = limits.max + pad;
    const minSpan = Math.max(1e-6 * spanRaw, 1e-9);
    return { a, b, limLo, limHi, minSpan };
  }
  if (base.type === 'log') {
    const a = Math.log10(Math.max(1e-6, base.min));
    const b = Math.log10(Math.max(1e-5, base.max));
    const logLoBase = Math.log10(Math.max(1e-3, limits.min > 0 ? limits.min : 1));
    const logHiBase = Math.log10(Math.max(10, limits.max));
    const decSpan = Math.max(1, logHiBase - logLoBase);
    const pad = LIMIT_MARGIN_FRAC * decSpan;
    return {
      a,
      b,
      limLo: Math.max(-4, logLoBase - pad),
      limHi: logHiBase + pad,
      minSpan: LOG_MIN_SPAN_DECADES,
    };
  }
  // logicle / arcsinh: work in normalized display coordinate u where base covers [0, 1]
  const a = win ? win[0] : 0;
  const b = win ? win[1] : 1;
  return {
    a,
    b,
    limLo: -LIMIT_MARGIN_FRAC,
    limHi: 1 + LIMIT_MARGIN_FRAC,
    minSpan: 1e-6,
  };
}

function applyBounds(state: AxisDragState, a: number, b: number): AxisDragState {
  const { base } = state;
  if (base.type === 'linear') {
    return { base: { ...base, min: a, max: b }, win: undefined };
  }
  if (base.type === 'log') {
    const min = Math.pow(10, a);
    const max = Math.pow(10, b);
    return { base: { ...base, min, max }, win: undefined };
  }
  const nearFull = Math.abs(a) < 1e-6 && Math.abs(b - 1) < 1e-6;
  return { base, win: nearFull ? undefined : [a, b] };
}

/**
 * Clamp a panned interval [a, b] of fixed width L inside [limLo, limHi] without altering L
 * (unless L > limHi - limLo, in which case clamp to [limLo, limHi]).
 */
function clampPan(a: number, b: number, limLo: number, limHi: number): [number, number] {
  const L = b - a;
  if (L >= limHi - limLo) return [limLo, limHi];
  if (a < limLo) return [limLo, limLo + L];
  if (b > limHi) return [limHi - L, limHi];
  return [a, b];
}

/**
 * PAN: drag along the axis body by `dp` pixels (positive = toward higher value on axis,
 * i.e. rightward for X, upward for Y).
 *   shift = -dp * L / P ; a' = a + shift ; b' = b + shift
 * Preserves span L exactly when inside limits.
 */
export function panAxis(state: AxisDragState, dp: number, pixelLen: number, limits: AxisLimits): AxisDragState {
  if (!(pixelLen > 0) || !Number.isFinite(dp) || dp === 0) return state;
  const { a, b, limLo, limHi } = workingBounds(state, limits);
  const L = b - a;
  const shift = (-dp * L) / pixelLen;
  const [na, nb] = clampPan(a + shift, b + shift, limLo, limHi);
  return applyBounds(state, na, nb);
}

/**
 * ZOOM about cursor anchor `anchorFrac` in [0, 1] (0 = axis low end, 1 = axis high end).
 *   u0 = a + anchorFrac * L
 *   f  = clamp(exp(k * delta), 0.2, 5)
 *   a' = u0 - (u0 - a) * f ; b' = u0 + (b - u0) * f
 * Keeps anchor u0 fixed on screen when within limits and minimum span.
 */
export function zoomAxis(
  state: AxisDragState,
  anchorFrac: number,
  delta: number,
  limits: AxisLimits,
  k = ZOOM_SENSITIVITY,
): AxisDragState {
  if (!Number.isFinite(delta) || delta === 0) return state;
  const { a, b, limLo, limHi, minSpan } = workingBounds(state, limits);
  const L = b - a;
  const frac = clamp(anchorFrac, 0, 1);
  const u0 = a + frac * L;
  const rawF = Math.exp(k * delta);
  let f = clamp(rawF, ZOOM_MIN_FACTOR, ZOOM_MAX_FACTOR);
  const maxSpan = limHi - limLo;
  if (L * f < minSpan) f = minSpan / L;
  if (L * f > maxSpan) f = maxSpan / L;
  let na = u0 - (u0 - a) * f;
  let nb = u0 + (b - u0) * f;
  // Clamp to channel limits while preserving span if zooming out hit a boundary
  if (na < limLo) {
    const diff = limLo - na;
    na = limLo;
    nb = Math.min(limHi, nb + diff);
  }
  if (nb > limHi) {
    const diff = nb - limHi;
    nb = limHi;
    na = Math.max(limLo, na - diff);
  }
  if (nb - na < minSpan) {
    const mid = (na + nb) / 2;
    na = Math.max(limLo, mid - minSpan / 2);
    nb = Math.min(limHi, na + minSpan);
  }
  return applyBounds(state, na, nb);
}

/**
 * EDGE HANDLE: drag only the 'min' or 'max' end of the axis by `dp` pixels
 * (positive dp = toward higher values on screen, i.e. rightward for X, upward for Y).
 *   min end: a' = a + dp * L / P
 *   max end: b' = b + dp * L / P
 */
export function dragAxisEdge(
  state: AxisDragState,
  end: 'min' | 'max',
  dp: number,
  pixelLen: number,
  limits: AxisLimits,
): AxisDragState {
  if (!(pixelLen > 0) || !Number.isFinite(dp) || dp === 0) return state;
  const { a, b, limLo, limHi, minSpan } = workingBounds(state, limits);
  const L = b - a;
  const d = (dp * L) / pixelLen;
  let na = a;
  let nb = b;
  if (end === 'min') {
    na = clamp(a + d, limLo, b - minSpan);
  } else {
    nb = clamp(b + d, a + minSpan, limHi);
  }
  return applyBounds(state, na, nb);
}

/**
 * LOGICLE WIDTH W DRAG: Shift+drag near zero region scales W exponentially while keeping T, M, A valid.
 *   W' = clamp(W * exp(k * dp), 0, min(2.0, M/2 - 1e-4, M - A - 1e-4))
 * Also ensures -A <= W' when A < 0 (Parks-Roederer-Moore domain).
 */
export function dragLogicleW(def: Extract<BaseScaleDef, { type: 'logicle' }>, dp: number, k = 0.004): Extract<BaseScaleDef, { type: 'logicle' }> {
  if (!Number.isFinite(dp) || dp === 0) return def;
  const baseW = def.W > 1e-4 ? def.W : 0.05;
  const maxAllowed = Math.min(LOGICLE_W_MAX, def.M / 2 - 1e-4, (def.M - def.A) / 2 - 1e-4);
  const minAllowed = Math.max(0, -def.A);
  const raw = baseW * Math.exp(k * dp);
  const W = Math.round(clamp(raw, minAllowed, Math.max(minAllowed, maxAllowed)) * 1000) / 1000;
  // strip flowjo table when W changes so FlowState's native Moore-Parks Logicle is used cleanly
  const { flowjo: _fj, ...rest } = def;
  return { ...rest, W };
}

/** Check whether a normalized axis fraction `frac` (0..1) is within the zero/linear region of a logicle scale. */
export function isInLogicleZeroRegion(def: ScaleDef, frac: number): boolean {
  const { base, win } = cleanBase(def);
  if (base.type !== 'logicle') return false;
  const sc = makeScale(base);
  const uZero = sc.fwd(0);
  const uWin = win ? win[0] + frac * (win[1] - win[0]) : frac;
  const halfWidth = Math.max(0.18, (base.W / Math.max(1, base.M + base.A)) * 1.6);
  return Math.abs(uWin - uZero) <= halfWidth;
}

/** Resolve visible min and max in raw channel units for tooltips and numeric synchronization. */
export function axisVisibleRawBounds(state: AxisDragState): { minRaw: number; maxRaw: number } {
  const sc = makeScale(state.base);
  const u0 = state.win ? state.win[0] : 0;
  const u1 = state.win ? state.win[1] : 1;
  return { minRaw: sc.inv(u0), maxRaw: sc.inv(u1) };
}

/** Convenience: convert a ScaleDef + optional plot xWin/yWin into AxisDragState. */
export function axisDragStateFrom(def: ScaleDef, win?: [number, number]): AxisDragState {
  if (def.type === 'window') return { base: def.base, win: [def.u0, def.u1] };
  return { base: def, win: win ? [win[0], win[1]] : undefined };
}
