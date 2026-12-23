// SPDX-License-Identifier: AGPL-3.0-only
// Reusable accessible compensation spillover slider (in-plot edges & Compensation page).
// Supports:
//   - Drag thumb: continuous, snapped to 0.01 %
//   - Click track (off-thumb): ±1 % step toward click (never jumps)
//   - Fine tuners '<' / '>' at both ends: 0.01 % (Shift: 0.1 %), press-and-hold auto-repeat (400 ms delay, accelerates to 0.1 % at 1.5 s)
//   - Keyboard: Arrow = 0.01 %, Shift = 0.1 %, Ctrl = 1 %, Home/End = 0/100, Esc = revert interaction
//   - Numeric input (-10..100 %), double-click thumb = reset to loaded value
//   - Live partial-channel rAF preview (with Web Worker > 200k events) + 150 ms debounced workspace/stat commit
//   - Condition number guard (cond > 1e8 rejected with warning) + one undo entry per interaction.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as RKE, type PointerEvent as RPE } from 'react';
import {
  COMP_MAX_PCT,
  COMP_MIN_PCT,
  COMP_TRACK_MAX_PCT,
  COMP_TRACK_MIN_PCT,
  clampCompPct,
  invertMatrixChecked,
  snapCompPctFromTrack,
  stepCompFine,
  stepCompKey,
  stepCompTrackClick,
} from '../core/compensation';
import { engine } from '../core/engine';
import type { CompDef } from '../core/model';
import { useStore } from '../state/store';
import { computePartialComp } from '../workers/compJobs';
import './plotControls.css';

export interface CompSliderProps {
  /** Label shown on the slider, e.g. "FITC → PE". */
  label: string;
  /** Current spillover value in percent (-10 .. 100). */
  valuePct: number;
  /** Original / loaded spillover value in percent (for double-click reset & reference tick). */
  loadedValuePct?: number;
  /** Horizontal (default) or vertical (for right edge of 2D plots). */
  orientation?: 'horizontal' | 'vertical';
  /** Compact styling for plot edges. */
  compact?: boolean;
  /** Disabled (greyed out for non-matrix channels). */
  disabled?: boolean;
  /** Tooltip / disabled reason. */
  title?: string;
  /** Called immediately on every preview change (during drag / hold / keyboard). Return false or error string to reject (e.g. near-singular). */
  onPreview?: (nextPct: number) => string | null | void;
  /** Called on debounced commit or interaction end (commits workspace & stats). Return false or error string to reject. */
  onCommit: (nextPct: number, historyKey: string) => string | null | void;
  /** Called when interaction starts (e.g. break undo group). */
  onInteractionStart?: () => void;
  /** Called when interaction ends (clear transient preview). */
  onInteractionEnd?: () => void;
  /** Called when Escape reverts the interaction to startPct. */
  onRevert?: (startPct: number) => void;
  /** Stable undo group key prefix for this slider. */
  undoKey: string;
  /** Optional warning text displayed inline. */
  warning?: string | null;
}

/**
 * Helper to validate & apply a single off-diagonal spillover edit (i, j) to a CompDef:
 * - Validates `cond(S) <= 1e8` before applying.
 * - For live preview (`commit=false`): recomputes ONLY `previewChannels` via `computePartialComp`
 *   (sync <= 200k events, worker > 200k events) and pushes into `engine.setCompPreview`.
 * - For commit (`commit=true`): updates `ws.compensations` in Zustand with `historyKey` (one undo step per gesture)
 *   and clears the transient preview.
 */
export function useLiveCompEditor(
  comp: CompDef | null | undefined,
  sampleId: string | null | undefined,
  i: number,
  j: number,
  previewChannels: string[],
) {
  const [warn, setWarn] = useState<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pendingPctRef = useRef<number | null>(null);
  const commitTimerRef = useRef<number | null>(null);

  const cancelTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => () => {
    cancelTimers();
  }, [cancelTimers]);

  const buildCandidateMatrix = useCallback(
    (nextPct: number): { matrix: number[][]; error?: string } | null => {
      if (!comp || i < 0 || j < 0 || i === j || i >= comp.matrix.length || j >= comp.matrix.length) return null;
      const m = comp.matrix.map((r) => r.slice());
      m[i][j] = nextPct / 100;
      try {
        invertMatrixChecked(m);
        return { matrix: m };
      } catch (e) {
        return { matrix: m, error: e instanceof Error ? e.message : 'Matrix near-singular' };
      }
    },
    [comp, i, j],
  );

  const commitNow = useCallback(
    (nextPct: number, historyKey: string): string | null => {
      if (!comp) return null;
      const cand = buildCandidateMatrix(nextPct);
      if (!cand) return null;
      if (cand.error) {
        setWarn(cand.error);
        return cand.error;
      }
      setWarn(null);
      if (sampleId) engine.clearCompPreview(sampleId);
      const st = useStore.getState();
      st.update((w) => {
        const c = w.compensations.find((x) => x.id === comp.id);
        if (!c) return;
        if (!c.initialMatrix) c.initialMatrix = c.matrix.map((r) => r.slice());
        c.matrix[i][j] = nextPct / 100;
        if (c.source === 'file') c.source = 'manual';
      }, historyKey);
      return null;
    },
    [comp, sampleId, i, j, buildCandidateMatrix],
  );

  const previewNow = useCallback(
    (nextPct: number, historyKey: string): string | null => {
      if (!comp) return null;
      const cand = buildCandidateMatrix(nextPct);
      if (!cand) return null;
      if (cand.error) {
        setWarn(cand.error);
        return cand.error;
      }
      setWarn(null);
      pendingPctRef.current = nextPct;

      // rAF-throttled partial-channel recompute for immediate plot redraw
      if (rafRef.current === null && sampleId) {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          const pct = pendingPctRef.current;
          if (pct === null || !comp || !sampleId) return;
          const ds = engine.uncompensatedDataset(sampleId);
          if (!ds) return;
          const c2 = buildCandidateMatrix(pct);
          if (!c2 || c2.error) return;
          abortRef.current?.abort();
          const ac = new AbortController();
          abortRef.current = ac;
          void computePartialComp(ds.data, ds.index, comp.channels, c2.matrix, previewChannels, ac.signal)
            .then((res) => {
              if (!ac.signal.aborted && res.byName.size) {
                engine.setCompPreview(sampleId, comp.id, res.byName);
              }
            })
            .catch(() => {
              /* aborted or transient */
            });
        });
      }

      // 150 ms debounced workspace/stat commit during sustained drag/hold
      if (commitTimerRef.current !== null) window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = window.setTimeout(() => {
        commitTimerRef.current = null;
        if (pendingPctRef.current !== null) {
          commitNow(pendingPctRef.current, historyKey);
        }
      }, 150);

      return null;
    },
    [comp, sampleId, previewChannels, buildCandidateMatrix, commitNow],
  );

  const start = useCallback(() => {
    useStore.getState().breakGroup();
    setWarn(null);
  }, []);

  const end = useCallback(() => {
    cancelTimers();
    if (sampleId) engine.clearCompPreview(sampleId);
  }, [cancelTimers, sampleId]);

  const revert = useCallback(
    (startPct: number, historyKey: string) => {
      cancelTimers();
      if (sampleId) engine.clearCompPreview(sampleId);
      setWarn(null);
      const st = useStore.getState();
      st.cancelGroup(historyKey);
      // Ensure exact restoration even if nothing had committed yet
      if (comp && Math.abs(comp.matrix[i][j] * 100 - startPct) > 1e-6) {
        commitNow(startPct, historyKey + ':rev');
      }
    },
    [cancelTimers, sampleId, comp, i, j, commitNow],
  );

  return { warn, setWarn, previewNow, commitNow, start, end, revert };
}

export function CompSlider({
  label,
  valuePct,
  loadedValuePct,
  orientation = 'horizontal',
  compact = false,
  disabled = false,
  title,
  onPreview,
  onCommit,
  onInteractionStart,
  onInteractionEnd,
  onRevert,
  undoKey,
  warning,
}: CompSliderProps) {
  const vertical = orientation === 'vertical';
  const [localPct, setLocalPct] = useState<number | null>(null);
  const [textVal, setTextVal] = useState<string | null>(null);
  const [localWarn, setLocalWarn] = useState<string | null>(null);
  const displayPct = localPct ?? clampCompPct(valuePct);

  const trackRef = useRef<HTMLDivElement>(null);
  const startPctRef = useRef<number>(displayPct);
  const curPctRef = useRef<number>(displayPct);
  curPctRef.current = displayPct;

  const holdTimeoutRef = useRef<number | null>(null);
  const holdIntervalRef = useRef<number | null>(null);
  const draggingRef = useRef(false);

  const stopHold = useCallback(() => {
    if (holdTimeoutRef.current !== null) {
      window.clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }
    if (holdIntervalRef.current !== null) {
      window.clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
  }, []);

  useEffect(() => stopHold, [stopHold]);

  const applyPreview = useCallback(
    (next: number) => {
      const clamped = clampCompPct(next);
      const err = onPreview ? onPreview(clamped) : null;
      if (typeof err === 'string' && err) {
        setLocalWarn(err);
        return false;
      }
      setLocalWarn(null);
      setLocalPct(clamped);
      curPctRef.current = clamped;
      return true;
    },
    [onPreview],
  );

  const applyCommit = useCallback(
    (next: number) => {
      const clamped = clampCompPct(next);
      const err = onCommit(clamped, undoKey);
      if (typeof err === 'string' && err) {
        setLocalWarn(err);
        return false;
      }
      setLocalWarn(null);
      setLocalPct(null);
      curPctRef.current = clamped;
      return true;
    },
    [onCommit, undoKey],
  );

  // Track fraction [0, 1] from pointer client coords
  const trackFracFromClient = (clientX: number, clientY: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (vertical) {
      if (!(r.height > 0)) return 0;
      return Math.max(0, Math.min(1, (r.bottom - clientY) / r.height));
    }
    if (!(r.width > 0)) return 0;
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  };

  // Thumb pointer drag
  const onThumbPointerDown = (e: RPE<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    startPctRef.current = curPctRef.current;
    onInteractionStart?.();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const frac = trackFracFromClient(ev.clientX, ev.clientY);
      const next = snapCompPctFromTrack(frac);
      applyPreview(next);
    };
    const onUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      applyCommit(curPctRef.current);
      onInteractionEnd?.();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Track click (off-thumb): move ±1 % toward click, do NOT jump!
  const onTrackPointerDown = (e: RPE<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.cs-thumb')) return;
    e.preventDefault();
    e.stopPropagation();
    startPctRef.current = curPctRef.current;
    onInteractionStart?.();
    const frac = trackFracFromClient(e.clientX, e.clientY);
    const clickPct = COMP_TRACK_MIN_PCT + frac * (COMP_TRACK_MAX_PCT - COMP_TRACK_MIN_PCT);
    const next = stepCompTrackClick(curPctRef.current, clickPct);
    applyCommit(next);
    onInteractionEnd?.();
    trackRef.current?.focus();
  };

  // Double-click thumb = reset to loaded value
  const onThumbDoubleClick = (e: React.MouseEvent) => {
    if (disabled || loadedValuePct === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    onInteractionStart?.();
    applyCommit(loadedValuePct);
    onInteractionEnd?.();
  };

  // Fine-tuner button (< or >): single click = 0.01 %, Shift = 0.1 %, press-and-hold auto-repeat after 400 ms (accelerates to 0.1 % at 1.5 s)
  const onFinePointerDown = (dir: -1 | 1) => (e: RPE<HTMLButtonElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    stopHold();
    startPctRef.current = curPctRef.current;
    onInteractionStart?.();
    const shiftInitial = e.shiftKey;
    const first = stepCompFine(curPctRef.current, dir, shiftInitial);
    applyPreview(first);

    const t0 = performance.now();
    holdTimeoutRef.current = window.setTimeout(() => {
      holdIntervalRef.current = window.setInterval(() => {
        const elapsed = performance.now() - t0;
        const accelerated = shiftInitial || elapsed >= 1500;
        const nxt = stepCompFine(curPctRef.current, dir, accelerated);
        applyPreview(nxt);
      }, 65);
    }, 400);

    const finish = () => {
      stopHold();
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      applyCommit(curPctRef.current);
      onInteractionEnd?.();
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  // Keyboard support on slider track
  const onTrackKeyDown = (e: RKE<HTMLDivElement>) => {
    if (disabled) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setLocalPct(null);
      setLocalWarn(null);
      onRevert?.(startPctRef.current);
      onInteractionEnd?.();
      return;
    }
    const next = stepCompKey(curPctRef.current, e.key, {
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
    });
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    applyCommit(next);
  };

  const onTrackFocus = () => {
    startPctRef.current = curPctRef.current;
    onInteractionStart?.();
  };

  const onTrackBlur = () => {
    if (localPct !== null) {
      applyCommit(localPct);
      onInteractionEnd?.();
    }
  };

  // Numeric field commit
  const commitText = () => {
    if (textVal === null) return;
    const parsed = parseFloat(textVal.replace(',', '.'));
    setTextVal(null);
    if (!Number.isFinite(parsed)) return;
    onInteractionStart?.();
    applyCommit(clampCompPct(parsed));
    onInteractionEnd?.();
  };

  // Visual track position (track represents 0..100%; values < 0 clamp thumb to 0% visually and highlight negative)
  const clampedTrackPct = Math.max(COMP_TRACK_MIN_PCT, Math.min(COMP_TRACK_MAX_PCT, displayPct));
  const posPct = ((clampedTrackPct - COMP_TRACK_MIN_PCT) / (COMP_TRACK_MAX_PCT - COMP_TRACK_MIN_PCT)) * 100;
  const loadedPosPct =
    loadedValuePct !== undefined
      ? ((Math.max(COMP_TRACK_MIN_PCT, Math.min(COMP_TRACK_MAX_PCT, loadedValuePct)) - COMP_TRACK_MIN_PCT) / (COMP_TRACK_MAX_PCT - COMP_TRACK_MIN_PCT)) * 100
      : null;

  const shownWarn = warning || localWarn;
  const formatted = displayPct.toFixed(2);

  // For vertical orientation, '+' sits at top (higher spillover), '-' at bottom
  const firstDir: -1 | 1 = vertical ? 1 : -1;
  const secondDir: -1 | 1 = vertical ? -1 : 1;
  const firstGlyph = vertical ? '▲' : '‹';
  const secondGlyph = vertical ? '▼' : '›';

  return (
    <div
      className={`cs-wrap${compact ? ' cs-compact' : ''}${vertical ? ' cs-vertical' : ''}${disabled ? ' cs-disabled' : ''}`}
      title={title ?? `${label}: ${formatted} % (drag thumb: 0.01 %, click track: ±1 %, buttons: ±0.01 % / Shift ±0.1 %, double-click thumb: reset)`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="cs-label" title={`${label} ${formatted} %`}>
        {compact && !vertical ? `${label}` : label}
      </span>

      <button
        type="button"
        className="cs-fine"
        disabled={disabled}
        aria-label={`${label} ${firstDir > 0 ? 'increase' : 'decrease'} 0.01 percent`}
        title={firstDir > 0 ? 'Increase 0.01 % (Shift: 0.1 %, hold to repeat)' : 'Decrease 0.01 % (Shift: 0.1 %, hold to repeat)'}
        onPointerDown={onFinePointerDown(firstDir)}
      >
        {firstGlyph}
      </button>

      <div
        ref={trackRef}
        className="cs-track"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-orientation={orientation}
        aria-valuemin={COMP_MIN_PCT}
        aria-valuemax={COMP_MAX_PCT}
        aria-valuenow={displayPct}
        aria-valuetext={`${formatted} percent`}
        aria-disabled={disabled || undefined}
        onPointerDown={onTrackPointerDown}
        onKeyDown={onTrackKeyDown}
        onFocus={onTrackFocus}
        onBlur={onTrackBlur}
      >
        <div className="cs-rail">
          <div
            className={`cs-fill${displayPct < 0 ? ' cs-neg' : ''}`}
            style={vertical ? { height: `${posPct}%` } : { width: `${posPct}%` }}
          />
          {loadedPosPct !== null && (
            <div
              className="cs-loaded-mark"
              style={vertical ? { bottom: `${loadedPosPct}%` } : { left: `${loadedPosPct}%` }}
            />
          )}
          <div
            className="cs-thumb"
            style={vertical ? { bottom: `${posPct}%` } : { left: `${posPct}%` }}
            onPointerDown={onThumbPointerDown}
            onDoubleClick={onThumbDoubleClick}
          />
        </div>
      </div>

      <button
        type="button"
        className="cs-fine"
        disabled={disabled}
        aria-label={`${label} ${secondDir > 0 ? 'increase' : 'decrease'} 0.01 percent`}
        title={secondDir > 0 ? 'Increase 0.01 % (Shift: 0.1 %, hold to repeat)' : 'Decrease 0.01 % (Shift: 0.1 %, hold to repeat)'}
        onPointerDown={onFinePointerDown(secondDir)}
      >
        {secondGlyph}
      </button>

      <input
        className="cs-num"
        aria-label={`${label} percent`}
        inputMode="decimal"
        disabled={disabled}
        value={textVal ?? formatted}
        onFocus={(e) => {
          setTextVal(formatted);
          e.currentTarget.select();
        }}
        onChange={(e) => setTextVal(e.target.value)}
        onBlur={commitText}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commitText();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setTextVal(null);
            e.currentTarget.blur();
          }
        }}
      />
      {!vertical && <span className="cs-unit">%</span>}
      {shownWarn && (
        <span className="cs-warn" role="alert" title={shownWarn}>
          ⚠
        </span>
      )}
    </div>
  );
}
