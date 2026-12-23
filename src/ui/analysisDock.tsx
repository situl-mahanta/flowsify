// Minimalist, handy analysis workspace controls: floating gating toolbar, live statistics dock,
// top-bar Views / Export menus, real autosave status label, and one-click Apply-gates-to-all action.
import { useEffect, useRef, useState } from 'react';
import { calibTools, popById, popChildren, type Population, type Workspace } from '../core/model';
import { engine } from '../core/engine';
import { applies, scopeLabel } from '../core/scope';
import { getSaveStatus, subscribeSaveStatus, type SaveStatus } from '../io/session';
import { exportGatingMLFile } from '../io/files';
import { currentPopulation, defaultPlotSize, newPlotItem, pickDefaultChannels, useStore, type Tool, type View } from '../state/store';
import { setPopScope } from '../state/scopeOps';
import { openUnmixView } from './unmix/draft';
import { addItems, findFreeSlot } from './layoutOps';
import { openGatingView } from './GatingView';
import { openPopulationPlot } from './popPlot';
import { requestSave } from './saveOps';
import { fitZoom } from './SheetView';
import { Icon } from './icons';
import { useLayout, useShellMode } from './shell';

/**
 * Promote scoped gates so they apply to all samples in one click (reversible via Undo).
 * If a specific scoped gate is selected, applies that gate; otherwise clears scope on all scoped gates.
 */
export function applyGatesToAllSamples() {
  const st = useStore.getState();
  const ws = st.ws;
  if (!ws.populations.length) {
    st.toast('Draw a gate first to apply it to all samples.', 'info');
    return;
  }
  const sel = st.ui.selectedPopId ? popById(ws, st.ui.selectedPopId) : undefined;
  if (sel?.scope) {
    setPopScope(sel.id, undefined);
    return;
  }
  const scoped = ws.populations.filter((p) => p.scope);
  if (!scoped.length) {
    st.toast(`All ${ws.populations.length} gate${ws.populations.length === 1 ? '' : 's'} already apply to every sample.`, 'info');
    return;
  }
  const n = scoped.length;
  st.update((w) => {
    for (const p of w.populations) {
      if (p.scope) delete p.scope;
    }
  });
  st.setUI((u) => ({ dataVersion: u.dataVersion + 1 }));
  const after = useStore.getState();
  after.toast(`Applied ${n} gate${n === 1 ? '' : 's'} to all ${after.ws.samples.length} samples.`, 'success', {
    action: {
      label: 'Undo',
      run: () => {
        const s = useStore.getState();
        if (s.ws === after.ws) s.undo();
        else s.toast('Other changes were made since. Use Undo (Ctrl+Z).', 'info');
      },
    },
  });
}

/** Quiet, real autosave indicator sitting next to the file name in the top bar. */
export function SaveStateLabel() {
  const [status, setStatus] = useState<SaveStatus>(() => getSaveStatus());
  useEffect(() => subscribeSaveStatus(setStatus), []);
  const text = status === 'saving' ? 'Saving…' : status === 'example' ? 'Example' : 'Saved';
  const title =
    status === 'saving'
      ? 'Saving changes to this browser’s IndexedDB…'
      : status === 'example'
        ? 'Example workspace — open your own FCS files to autosave'
        : 'All changes autosaved privately in this browser’s IndexedDB';
  return (
    <span className={`fl-save-state${status === 'saving' ? ' saving' : ''}`} title={title} aria-live="polite">
      {text}
    </span>
  );
}

/** Anchored popover wrapper used by the minimal Views and Export menus in the top bar. */
function useMenuDismiss(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose]);
  return ref;
}

const VIEW_ITEMS: { id: View; label: string; hint: string }[] = [
  { id: 'sheet', label: 'Plots', hint: 'Worksheet & gating canvas' },
  { id: 'tables', label: 'Statistics', hint: 'Multi-sample tables & export' },
  { id: 'plate', label: 'Plates', hint: '96/384-well heatmap layout' },
  { id: 'comp', label: 'Compensation', hint: 'Spillover matrix & controls' },
  { id: 'unmix', label: 'Unmixing', hint: 'Spectral unmixing' },
  { id: 'calib', label: 'Calibration', hint: 'MESF & Mie size beads' },
  { id: 'prolif', label: 'Proliferation', hint: 'Dye dilution modeling' },
  { id: 'highdim', label: 'High-Dim', hint: 'PCA, DownSample & concat' },
];

/** Clean top-bar menu housing secondary views, file import, and optional full toolbar toggle. */
export function ViewsMenuButton({
  openFcs,
  openFolder,
  openWorkspace,
  importGatingML,
  onAbout,
}: {
  openFcs: () => void;
  openFolder: () => void;
  openWorkspace: () => void;
  importGatingML: () => void;
  onAbout: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ws = useStore((s) => s.ws);
  const view = useStore((s) => s.ui.view);
  const showRibbon = useLayout((s) => s.showRibbon);
  const st = useStore.getState();
  const tools = calibTools(ws);
  const hasCalib = tools.mesf || tools.size;
  const ref = useMenuDismiss(open, () => setOpen(false));

  const go = (v: View) => {
    setOpen(false);
    if (v === 'unmix') openUnmixView();
    else st.setUI({ view: v });
  };

  return (
    <div className="fl-menu-wrap" ref={ref}>
      <button
        type="button"
        className={`tb-btn fl-nav-btn${open ? ' on' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch analysis view, open files, or show full toolbar"
        onClick={() => setOpen((o) => !o)}
      >
        <span>Views</span>
        <ChevronDown />
      </button>
      {open && (
        <div className="fl-pop-menu" role="menu" aria-label="Views and tools">
          <div className="fl-pop-sec">Views</div>
          {VIEW_ITEMS.filter((it) => it.id !== 'calib' || hasCalib).map((it) => (
            <button
              key={it.id}
              type="button"
              role="menuitem"
              className={`fl-pop-item${view === it.id ? ' on' : ''}`}
              title={it.hint}
              onClick={() => go(it.id)}
            >
              <span>{it.label}</span>
              {view === it.id && <span className="fl-pop-check" aria-hidden="true">•</span>}
            </button>
          ))}
          <hr className="fl-pop-hr" />
          <div className="fl-pop-sec">Files</div>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); openFcs(); }}>
            <span>Open FCS / LMD…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); openFolder(); }}>
            <span>Open folder…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); openWorkspace(); }}>
            <span>Open workspace / .wsp…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); importGatingML(); }}>
            <span>Import Gating-ML…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); st.setUI({ dialog: { kind: 'confirmNew' } }); }}>
            <span>New analysis…</span>
          </button>
          <hr className="fl-pop-hr" />
          <button
            type="button"
            role="menuitem"
            className={`fl-pop-item${showRibbon ? ' on' : ''}`}
            onClick={() => {
              setOpen(false);
              useLayout.getState().set({ showRibbon: !showRibbon });
            }}
          >
            <span>{showRibbon ? 'Hide full toolbar' : 'Show full toolbar'}</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); st.setUI({ dialog: { kind: 'guide' } }); }}>
            <span>Getting started</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); st.setUI({ dialog: { kind: 'shortcuts' } }); }}>
            <span>Keyboard shortcuts</span>
            <kbd className="fl-kbd">?</kbd>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setOpen(false); onAbout(); }}>
            <span>About &amp; licenses</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** Primary top-bar Export button with clean dropdown menu for figures, gated data, and workspace files. */
export function ExportMenuButton() {
  const [open, setOpen] = useState(false);
  const selectedPopId = useStore((s) => s.ui.selectedPopId);
  const st = useStore.getState();
  const ref = useMenuDismiss(open, () => setOpen(false));

  const run = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  return (
    <div className="fl-menu-wrap" ref={ref}>
      <button
        type="button"
        className="btn sm primary fl-export-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Export figures, gated data, or workspace"
        onClick={() => setOpen((o) => !o)}
      >
        <span>Export</span>
        <ChevronDown />
      </button>
      {open && (
        <div className="fl-pop-menu fl-pop-right" role="menu" aria-label="Export options">
          <div className="fl-pop-sec">Figure</div>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => st.setUI({ dialog: { kind: 'export', payload: { format: 'png' } } }))}>
            <span>PNG image…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => st.setUI({ dialog: { kind: 'export', payload: { format: 'svg' } } }))}>
            <span>SVG vector…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => st.setUI({ dialog: { kind: 'export', payload: { format: 'pdf' } } }))}>
            <span>PDF figure…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => st.setUI({ dialog: { kind: 'export', payload: { format: 'tiff' } } }))}>
            <span>TIFF (journal)…</span>
          </button>
          <hr className="fl-pop-hr" />
          <div className="fl-pop-sec">Data</div>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => st.setUI({ dialog: { kind: 'exportPop', payload: { popId: selectedPopId ?? 'root' } } }))}>
            <span>Populations (FCS / CSV)…</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => exportGatingMLFile())}>
            <span>Gating-ML 2.0 (.xml)</span>
          </button>
          <hr className="fl-pop-hr" />
          <div className="fl-pop-sec">Workspace</div>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => requestSave('json'))}>
            <span>Save workspace (.json)</span>
            <kbd className="fl-kbd">⌘S</kbd>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => requestSave('bundle'))}>
            <span>Save with data (.zip)</span>
          </button>
          <button type="button" role="menuitem" className="fl-pop-item" onClick={() => run(() => requestSave('template'))}>
            <span>Save as template</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** Floating minimalist gating toolbar anchored cleanly above the plot stage. */
export function FloatingGateBar() {
  const tool = useStore((s) => s.ui.tool);
  const ws = useStore((s) => s.ws);
  const activeSheetId = useStore((s) => s.ui.activeSheetId);
  const selIds = useStore((s) => s.ui.selectedItemIds);
  const hasScoped = ws.populations.some((p) => !!p.scope);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useMenuDismiss(moreOpen, () => setMoreOpen(false));
  const st = useStore.getState();
  const sheet = ws.worksheets.find((w) => w.id === activeSheetId) ?? ws.worksheets[0];
  const selPlot = sheet?.items.some((i) => i.kind === 'plot' && selIds.includes(i.id)) ?? false;

  const setTool = (t: Tool) => {
    setMoreOpen(false);
    st.setUI({ tool: t, view: 'sheet' });
  };

  const addPseudoPlot = () => {
    setMoreOpen(false);
    if (!sheet) return;
    const pop = currentPopulation();
    const { fsc, ssc } = pickDefaultChannels(ws, { popId: pop === 'root' ? null : pop });
    const { w, h } = defaultPlotSize();
    const { x, y } = findFreeSlot(sheet, w, h);
    addItems(sheet.id, [newPlotItem('pseudo', fsc, ssc, x, y, w, h, pop)]);
  };

  const mainTools: { id: Tool; label: string; key: string; icon: JSX.Element }[] = [
    { id: 'select', label: 'Select', key: 'V', icon: <Icon.cursor /> },
    { id: 'rect', label: 'Rectangle', key: 'R', icon: <Icon.rect /> },
    { id: 'polygon', label: 'Polygon', key: 'P', icon: <Icon.polygon /> },
    { id: 'ellipse', label: 'Ellipse', key: 'E', icon: <Icon.ellipse /> },
    { id: 'quadrant', label: 'Quadrant', key: 'Q', icon: <Icon.quadrant /> },
  ];

  const extraActive = tool === 'range' || tool === 'split' || tool === 'autogate' || tool === 'text' || tool === 'zoom';

  return (
    <div className="fl-float-gate" role="toolbar" aria-label="Gating tools" onPointerDown={(e) => e.stopPropagation()}>
      {mainTools.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`fl-gt-btn${tool === t.id ? ' on' : ''}`}
          aria-pressed={tool === t.id}
          aria-label={`${t.label} (${t.key})`}
          title={`${t.label} (${t.key})`}
          onClick={() => setTool(t.id)}
        >
          {t.icon}
        </button>
      ))}
      <div className="fl-menu-wrap" ref={moreRef}>
        <button
          type="button"
          className={`fl-gt-btn${moreOpen || extraActive ? ' on' : ''}`}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          aria-label="More tools"
          title="More gating and plot tools"
          onClick={() => setMoreOpen((o) => !o)}
        >
          <MoreDotsIcon />
        </button>
        {moreOpen && (
          <div className="fl-pop-menu fl-pop-center" role="menu" aria-label="More tools">
            <button type="button" role="menuitem" className={`fl-pop-item${tool === 'range' ? ' on' : ''}`} onClick={() => setTool('range')}>
              <span>Range gate</span>
              <kbd className="fl-kbd">H</kbd>
            </button>
            <button type="button" role="menuitem" className={`fl-pop-item${tool === 'split' ? ' on' : ''}`} onClick={() => setTool('split')}>
              <span>Split gate</span>
              <kbd className="fl-kbd">S</kbd>
            </button>
            <button type="button" role="menuitem" className={`fl-pop-item${tool === 'autogate' ? ' on' : ''}`} onClick={() => setTool('autogate')}>
              <span>Auto gate</span>
              <kbd className="fl-kbd">W</kbd>
            </button>
            <button type="button" role="menuitem" className={`fl-pop-item${tool === 'text' ? ' on' : ''}`} onClick={() => setTool('text')}>
              <span>Text label</span>
              <kbd className="fl-kbd">T</kbd>
            </button>
            <button type="button" role="menuitem" className={`fl-pop-item${tool === 'zoom' ? ' on' : ''}`} onClick={() => setTool('zoom')}>
              <span>Zoom tool</span>
              <kbd className="fl-kbd">Z</kbd>
            </button>
            <hr className="fl-pop-hr" />
            <button type="button" role="menuitem" className="fl-pop-item" onClick={addPseudoPlot}>
              <span>New plot</span>
            </button>
            <button type="button" role="menuitem" className="fl-pop-item" disabled={!selPlot} onClick={() => { setMoreOpen(false); openGatingView(); }}>
              <span>Focus gating view</span>
              <kbd className="fl-kbd">↵</kbd>
            </button>
            <button type="button" role="menuitem" className="fl-pop-item" onClick={() => { setMoreOpen(false); fitZoom('page'); }}>
              <span>Fit page</span>
              <kbd className="fl-kbd">⇧1</kbd>
            </button>
          </div>
        )}
      </div>
      <span className="fl-gt-sep" aria-hidden="true" />
      <button
        type="button"
        className={`fl-gt-text${hasScoped ? ' accent' : ''}`}
        title={hasScoped ? 'Apply scoped gates to all samples in one click' : 'All gates apply to every sample (click to confirm or apply selected)'}
        disabled={ws.populations.length === 0}
        onClick={applyGatesToAllSamples}
      >
        Apply all
      </button>
    </div>
  );
}

/** Walk the gate hierarchy in display order for the live statistics table. */
function orderedPops(ws: Workspace): { pop: Population | null; depth: number }[] {
  const out: { pop: Population | null; depth: number }[] = [{ pop: null, depth: 0 }];
  const walk = (parentId: string | null, depth: number) => {
    for (const p of popChildren(ws, parentId)) {
      out.push({ pop: p, depth });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 1);
  return out;
}

const fmtPct = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1)}%` : '—');
const fmtCount = (v: number) => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '—');

/** Collapsible live statistics table docked right beneath the plot canvas. */
export function LiveStatsDock() {
  const ws = useStore((s) => s.ws);
  const active = useStore((s) => s.ui.activeSampleId);
  const selectedPopId = useStore((s) => s.ui.selectedPopId);
  useStore((s) => s.ui.dataVersion);
  const mode = useShellMode();
  const statsOpenPref = useLayout((s) => s.statsOpen);
  const open = statsOpenPref ?? mode === 'wide';
  const st = useStore.getState();

  const sample = active ? ws.samples.find((s) => s.id === active) : undefined;
  const hasData = !!active && engine.has(active);
  const total = hasData && active ? engine.eventCount(active) : NaN;
  const rows = orderedPops(ws);
  const toggle = () => useLayout.getState().set({ statsOpen: !open });

  // Build compact summary for collapsed state
  const summaryParts: string[] = [];
  if (sample && hasData) {
    summaryParts.push(sample.name);
    summaryParts.push(`${fmtCount(total)} events`);
    const topPops = ws.populations.slice(0, 2);
    for (const p of topPops) {
      if (!applies(ws, active, p.id)) continue;
      const n = engine.countForDisplay(ws, active!, p.id);
      const pn = p.parentId ? engine.countForDisplay(ws, active!, p.parentId) : total;
      if (n !== null && pn !== null && pn > 0) summaryParts.push(`${p.name}: ${((100 * n) / pn).toFixed(1)}%`);
    }
  } else {
    summaryParts.push('No sample loaded');
  }

  return (
    <section className={`fl-stats-dock${open ? ' open' : ''}`} aria-label="Live statistics">
      <button type="button" className="fl-stats-head" aria-expanded={open} onClick={toggle} title={open ? 'Collapse live statistics' : 'Expand live statistics'}>
        <span className="fl-stats-title">Statistics</span>
        <span className="fl-stats-summary">{summaryParts.join(' · ')}</span>
        <span className="fl-stats-chev" aria-hidden="true">
          {open ? <ChevronDown /> : <ChevronUp />}
        </span>
      </button>
      {open && (
        <div className="fl-stats-body">
          {!hasData ? (
            <div className="fl-stats-empty">Open an FCS file to see live gate counts.</div>
          ) : (
            <table className="fl-stats-tbl">
              <thead>
                <tr>
                  <th className="left">Population</th>
                  <th>Count</th>
                  <th>% Parent</th>
                  <th>% Total</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ pop, depth }) => {
                  const id = pop?.id ?? 'root';
                  const ok = !pop || applies(ws, active, pop.id);
                  const n0 = ok ? engine.countForDisplay(ws, active!, id) : NaN;
                  const pn0 = ok ? (pop ? engine.countForDisplay(ws, active!, pop.parentId ?? 'root') : total) : NaN;
                  const n = n0 === null ? NaN : n0;
                  const pn = pn0 === null ? NaN : pn0;
                  const pctParent = pop ? (pn > 0 && Number.isFinite(n) ? (100 * n) / pn : NaN) : 100;
                  const pctTotal = total > 0 && Number.isFinite(n) ? (100 * n) / total : NaN;
                  const isSel = pop ? selectedPopId === pop.id : !selectedPopId;
                  return (
                    <tr
                      key={id}
                      className={isSel ? 'on' : undefined}
                      onClick={() => st.setUI({ selectedPopId: pop?.id ?? null, selectedItemIds: [], keyItemId: null })}
                      onDoubleClick={() => openPopulationPlot(id)}
                      title={pop ? `${pop.name}${pop.scope ? ` · ${scopeLabel(ws, pop.scope)}` : ''} — double-click to see cells inside` : 'All events — double-click to open plot'}
                    >
                      <td className="left">
                        <span className="fl-st-name" style={{ paddingLeft: Math.min(depth * 14, 70) }}>
                          <span className="fl-st-sw" style={{ background: pop?.color ?? 'var(--text-3)' }} aria-hidden="true" />
                          <span>{pop ? pop.name : 'All Events'}</span>
                        </span>
                      </td>
                      <td className="num">{n0 === null ? '…' : fmtCount(n)}</td>
                      <td className="num">{n0 === null || pn0 === null ? '…' : fmtPct(pctParent)}</td>
                      <td className="num">{n0 === null ? '…' : fmtPct(pctTotal)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}

const ChevronDown = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 9l6 6 6-6" />
  </svg>
);

const ChevronUp = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 15l-6-6-6 6" />
  </svg>
);

const MoreDotsIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="19" cy="12" r="1.8" />
  </svg>
);
