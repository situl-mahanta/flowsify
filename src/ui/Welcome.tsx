// Single-screen Flowsify Home: centered Three.js 3D flow cytometer that rotates only on scroll or drag.
// Zero sections below and no footer. Modules open upload, earlier analyses drawer, or concise "How it works".
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { newBlankWorkspace } from '../io/files';
import {
  currentSessionInfo,
  deleteRecent,
  downloadSavedSession,
  listRecent,
  openRecent,
  recentBytes,
  restoreInterrupted,
  restoreSession,
  restoreSettled,
  startAutosave,
  type RecentMeta,
} from '../io/session';
import { DEMO_NAME, loadDemo } from '../state/demo';
import { useStore } from '../state/store';
import { setupFor, type ExperimentSetup } from '../core/model';
import { APP_CONTACT_EMAIL, APP_GITHUB_URL, BRAND_NAME } from '../legal/meta';
import { Icon } from './icons';
import { LogoMark } from './Logo';
import { ThemeSwitcher } from './theme';
import { CytometerScene } from './CytometerScene';
import type { CytometerModuleId } from './cytometer3d/model';
import { shellMode, useLayout } from './shell';
import { fitLargeScreen } from './SheetView';
import { layoutOf } from '../render/plateChart';
import { engine } from '../core/engine';

/**
 * A fresh view of an analysis opened from the start screen, not the zoom or sample panel of the one before: 100 %
 * from the top left (big screens: the page fills the worksheet area, as after a start without the start screen); the
 * sample panel shows the list when the analysis has no plates.
 */
export function freshView() {
  const lay = useLayout.getState();
  if (lay.sampleView === 'plate' && !layoutOf(useStore.getState().ws, engine).plates.length) lay.set({ sampleView: 'list' });
  if (shellMode() === 'phone') return;
  const st = useStore.getState();
  if (st.ui.zoom !== 1) st.setUI({ zoom: 1 });
  requestAnimationFrame(() => {
    document.querySelector('.sheet-scroll')?.scrollTo(0, 0);
    fitLargeScreen();
  });
}
const fitSoon = freshView;

const SKIP_KEY = 'fs.welcome.skip';

/** Whether the start screen is shown when the app starts (the user can switch it off). */
export function welcomeAtStart(): boolean {
  try {
    return localStorage.getItem(SKIP_KEY) !== '1';
  } catch {
    return true;
  }
}

const SETUP_KEY = 'fs.newSetup';

/** The setup chosen last for a new analysis (conventional without calibrations the first time). */
function lastSetup(): ExperimentSetup {
  try {
    const v = JSON.parse(localStorage.getItem(SETUP_KEY) ?? 'null') as Partial<ExperimentSetup> | null;
    if (v && (v.kind === 'conventional' || v.kind === 'nanoscale')) return { kind: v.kind, mesf: !!v.mesf, size: !!v.size };
  } catch {
    /* unreadable: default */
  }
  return setupFor('conventional');
}

interface WelcomeState {
  open: boolean;
  /** opened when the app started (nothing is open behind it yet) or later from the logo */
  atStart: boolean;
  /** what a new analysis started here needs */
  setup: ExperimentSetup;
}
export const useWelcome = create<WelcomeState>(() => ({ open: false, atStart: false, setup: lastSetup() }));

/** Choose the setup of the next new analysis (remembered for the next time). */
export function setNewSetup(s: ExperimentSetup) {
  useWelcome.setState({ setup: s });
  try {
    localStorage.setItem(SETUP_KEY, JSON.stringify(s));
  } catch {
    /* not remembered */
  }
}

export function showWelcome(atStart = false) {
  useStore.setState((s) => ({ ui: { ...s.ui, toasts: [] } }));
  useWelcome.setState({ open: true, atStart });
}
function closeWelcome() {
  newPending = false;
  useWelcome.setState({ open: false, atStart: false });
  requestAnimationFrame(() => (document.querySelector('button.brand') as HTMLElement | null)?.focus({ preventScroll: true }));
}

/**
 * A file picker opened from the start screen: the new analysis starts only when files arrive (a cancelled picker keeps
 * everything as it was). The app's file inputs ask consumeNewPending() first.
 */
let newPending = false;
export function consumeNewPending(): boolean {
  const p = newPending && useWelcome.getState().open;
  newPending = false;
  return p;
}

/**
 * Leave the start screen for a new, empty analysis: what was open (or the stored session, at start) is kept as an
 * earlier analysis.
 */
export function startNewFromWelcome() {
  if (useWelcome.getState().atStart) restoreSettled();
  newBlankWorkspace(useWelcome.getState().setup);
  closeWelcome();
  startAutosave();
  if (shellMode() !== 'phone' && useStore.getState().ui.zoom !== 1) useStore.getState().setUI({ zoom: 1 });
}

// ------------------------------------------------------------------ formatting

function ago(t: number): string {
  const s = (Date.now() - t) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 2 * 86400) return 'yesterday';
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function fmtBytes(b: number): string {
  if (!(b > 0)) return '0 MB';
  if (b < 1e6) return `${Math.max(1, Math.round(b / 1e3))} kB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
  return `${(b / 1e9).toFixed(1)} GB`;
}

const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function metaLine(m: Pick<RecentMeta, 'samples' | 'plates' | 'populations'>): string {
  const parts = [plural(m.samples, 'sample')];
  if (m.plates) parts.push(plural(m.plates, 'plate'));
  if (m.populations) parts.push(plural(m.populations, 'gate'));
  return parts.join(' · ');
}

// ------------------------------------------------------------------ minimal icons

const MailIcon = () => (
  <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3 7 9 6 9-6" />
  </svg>
);

const GitHubIcon = () => (
  <svg viewBox="0 0 24 24" width={16} height={16} fill="currentColor" aria-hidden="true">
    <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.37 6.84 9.73.5.1.68-.22.68-.49 0-.24-.01-.88-.01-1.72-2.78.62-3.37-1.38-3.37-1.38-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.9 1.56 2.35 1.11 2.92.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.08 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05A9.34 9.34 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.6.69.49A10.26 10.26 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
  </svg>
);

const TrashIcon = () => (
  <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v6M14 11v6" />
  </svg>
);

// ------------------------------------------------------------------ component

export interface WelcomeActions {
  openFcs: () => void;
  openFolder: () => void;
  openWorkspace: () => void;
  help: () => void;
  about: () => void;
}

type HomePanel = null | 'recents' | 'how';

export function Welcome({ actions }: { actions: WelcomeActions }) {
  const { open, atStart } = useWelcome();
  const ws = useStore((s) => s.ws);
  const root = useRef<HTMLDivElement>(null);

  const [panel, setPanel] = useState<HomePanel>(null);
  const [stored, setStored] = useState<RecentMeta | null | undefined>(undefined);
  const [recent, setRecent] = useState<RecentMeta[] | null>(null);
  const [keptBytes, setKeptBytes] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);

  const interrupted = open && atStart && restoreInterrupted();

  const refresh = () => {
    void listRecent().then(setRecent);
    void recentBytes().then(setKeptBytes);
    if (atStart) void currentSessionInfo().then(setStored);
  };

  useEffect(() => {
    if (!open) return;
    setPanel(null);
    setConfirmDel(null);
    refresh();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Modal focus guard: isolate the app behind while the home screen is open.
  useEffect(() => {
    if (!open) return;
    const behind = Array.from(document.querySelectorAll<HTMLElement>('.app > :not(.welcome):not(.toasts):not(.modal-back):not(.dropzone-full):not(input)'));
    for (const el of behind) el.setAttribute('inert', '');
    return () => {
      for (const el of behind) el.removeAttribute('inert');
    };
  }, [open]);

  // Escape closes confirm -> open panel -> welcome screen (if opened over an active analysis).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.modal-back') || useStore.getState().ui.dialog) return;
      if (confirmDel) {
        e.preventDefault();
        e.stopPropagation();
        setConfirmDel(null);
        return;
      }
      if (panel) {
        e.preventDefault();
        e.stopPropagation();
        setPanel(null);
        return;
      }
      if (!atStart) {
        e.stopPropagation();
        closeWelcome();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, panel, confirmDel, atStart]);

  if (!open) return null;

  const openNow = !atStart && ws.samples.length > 0 && ws.name !== DEMO_NAME;
  const demoNow = !atStart && ws.name === DEMO_NAME;
  const cont: { name: string; meta: string; when?: string } | null = openNow
    ? { name: ws.name, meta: metaLine({ samples: ws.samples.length, plates: new Set(ws.samples.map((s) => s.plate).filter(Boolean)).size, populations: ws.populations.length }), when: 'open now' }
    : stored
      ? { name: stored.name, meta: metaLine(stored), when: `saved ${ago(stored.savedAt)}` }
      : null;

  const run = async (key: string, f: () => Promise<unknown> | void) => {
    setBusy(key);
    try {
      await f();
    } finally {
      setBusy(null);
    }
  };

  const newWith = (f: () => void) => () => {
    newPending = true;
    f();
  };

  const doContinue = () =>
    run('continue', async () => {
      if (!atStart) {
        closeWelcome();
        return;
      }
      closeWelcome();
      const r = await restoreSession();
      if (r.status === 'failed') useStore.getState().setUI({ dialog: { kind: 'restoreProblem', payload: { reason: 'failed', message: r.message } } });
      startAutosave();
      fitSoon();
    });

  const doExample = () => {
    if (atStart) restoreSettled();
    newBlankWorkspace();
    loadDemo();
    closeWelcome();
    startAutosave();
    fitSoon();
  };

  const doRecent = (id: string) =>
    run(id, async () => {
      if (atStart) restoreSettled();
      const ok = await openRecent(id);
      if (ok) {
        closeWelcome();
        startAutosave();
        fitSoon();
      } else {
        refresh();
      }
    });

  const doDelete = (id: string) =>
    run(`del:${id}`, async () => {
      await deleteRecent(id);
      setConfirmDel(null);
      refresh();
    });

  const handleModuleSelect = (id: CytometerModuleId) => {
    if (id === 'tube') {
      setPanel(null);
      newWith(actions.openFcs)();
    } else if (id === 'screen') {
      refresh();
      setPanel((prev) => (prev === 'recents' ? null : 'recents'));
    } else if (id === 'optics') {
      setPanel((prev) => (prev === 'how' ? null : 'how'));
    }
  };

  return (
    <div className="welcome fl-home" role="dialog" aria-modal="true" aria-label={`${BRAND_NAME} home`} ref={root}>
      {/* Full-viewport interactive Three.js cytometer stage (center-anchored, rotation only) */}
      <CytometerScene onSelectModule={handleModuleSelect} hideLabels={panel !== null} />

      {/* Minimal top chrome: wordmark left, 5-theme switcher right */}
      <header className="fl-home-top">
        <div className="fl-home-brand">
          <LogoMark size={26} />
          <span className="fl-home-wordmark">
            <b>Flows</b>ify
          </span>
        </div>
        <div className="fl-home-top-right">
          {!atStart && (
            <button type="button" className="fl-home-close" onClick={closeWelcome} title="Return to active analysis (Esc)">
              <Icon.close /> Close
            </button>
          )}
          <ThemeSwitcher compact />
        </div>
      </header>

      {/* Quiet bottom-left rotation hint */}
      <div className="fl-home-hint" aria-hidden="true">
        Drag or scroll to rotate
      </div>

      {/* Two small bottom-right contact icons (no footer bar) */}
      <div className="fl-home-contacts" aria-label="Contact links">
        <a
          className="fl-corner-icon"
          href={`mailto:${APP_CONTACT_EMAIL}`}
          title={`Email ${APP_CONTACT_EMAIL}`}
          aria-label={`Email ${APP_CONTACT_EMAIL}`}
        >
          <MailIcon />
        </a>
        <a
          className="fl-corner-icon"
          href={APP_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          title="GitHub"
          aria-label="GitHub repository profile"
        >
          <GitHubIcon />
        </a>
      </div>

      {/* Earlier Analyses Slide-Over Drawer (triggered by clicking the Analysis screen module) */}
      {panel === 'recents' && (
        <div className="fl-overlay-back" onClick={() => setPanel(null)}>
          <aside
            className="fl-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Earlier analyses"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="fl-drawer-head">
              <div>
                <h2 className="fl-drawer-title">Earlier analyses</h2>
                <p className="fl-drawer-sub">Saved privately in this browser&apos;s IndexedDB (up to 12).</p>
              </div>
              <button type="button" className="fl-icon-x" onClick={() => setPanel(null)} aria-label="Close earlier analyses">
                <Icon.close />
              </button>
            </div>

            {interrupted && (
              <div className="fl-drawer-warn" role="alert">
                <span>Your previous session stopped during restore.</span>
                <button type="button" className="btn sm" onClick={() => void downloadSavedSession()}>
                  Download backup
                </button>
              </div>
            )}

            <div className="fl-drawer-body">
              {cont && (
                <button type="button" className="fl-recent-card primary" onClick={doContinue} disabled={!!busy}>
                  <div className="fl-recent-main">
                    <span className="fl-recent-name">{cont.name}</span>
                    <span className="fl-recent-meta">
                      {cont.meta}
                      {cont.when ? ` · ${cont.when}` : ''}
                    </span>
                  </div>
                  <span className="fl-recent-open">{atStart ? 'Continue' : 'Open'}</span>
                </button>
              )}

              {!cont && demoNow && (
                <button type="button" className="fl-recent-card primary" onClick={closeWelcome}>
                  <div className="fl-recent-main">
                    <span className="fl-recent-name">{DEMO_NAME}</span>
                    <span className="fl-recent-meta">Example dataset · open now</span>
                  </div>
                  <span className="fl-recent-open">Open</span>
                </button>
              )}

              {recent === null ? (
                <p className="fl-drawer-empty">Loading saved analyses…</p>
              ) : recent.length === 0 && !cont ? (
                <div className="fl-drawer-empty-box">
                  <p>No earlier analyses yet.</p>
                  <button type="button" className="btn sm primary" onClick={newWith(actions.openFcs)}>
                    Upload sample
                  </button>
                </div>
              ) : (
                <div className="fl-recent-list">
                  {recent.map((r) => {
                    const isConfirm = confirmDel === r.id;
                    return (
                      <div key={r.id} className="fl-recent-row">
                        <button
                          type="button"
                          className="fl-recent-hit"
                          onClick={() => doRecent(r.id)}
                          disabled={!!busy}
                        >
                          <span className="fl-recent-name">{r.name}</span>
                          <span className="fl-recent-meta">
                            {metaLine(r)} · {ago(r.usedAt ?? r.savedAt)}
                            {r.bytes ? ` · ${fmtBytes(r.bytes)}` : ''}
                          </span>
                        </button>
                        {isConfirm ? (
                          <div className="fl-recent-confirm">
                            <button type="button" className="btn sm" onClick={() => setConfirmDel(null)}>
                              Keep
                            </button>
                            <button type="button" className="btn sm danger" onClick={() => doDelete(r.id)} disabled={!!busy}>
                              Delete
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="fl-recent-del"
                            aria-label={`Delete ${r.name}`}
                            title="Delete analysis"
                            onClick={() => setConfirmDel(r.id)}
                            disabled={!!busy}
                          >
                            <TrashIcon />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="fl-drawer-foot">
              <div className="fl-drawer-links">
                <button type="button" className="fl-text-btn" onClick={newWith(actions.openFolder)}>
                  Open folder
                </button>
                <span aria-hidden="true">·</span>
                <button type="button" className="fl-text-btn" onClick={newWith(actions.openWorkspace)}>
                  Import file / .wsp
                </button>
                <span aria-hidden="true">·</span>
                <button type="button" className="fl-text-btn" onClick={doExample}>
                  Try example
                </button>
              </div>
              {keptBytes > 0 && <div className="fl-drawer-bytes">{fmtBytes(keptBytes)} stored locally</div>}
            </div>
          </aside>
        </div>
      )}

      {/* Concise "How it works" Popover (triggered by clicking the Laser & optics module) */}
      {panel === 'how' && (
        <div className="fl-overlay-back center" onClick={() => setPanel(null)}>
          <section
            className="fl-how-card"
            role="dialog"
            aria-modal="true"
            aria-label="How Flowsify works"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="fl-drawer-head">
              <h2 className="fl-drawer-title">How it works</h2>
              <button type="button" className="fl-icon-x" onClick={() => setPanel(null)} aria-label="Close how it works">
                <Icon.close />
              </button>
            </div>
            <ol className="fl-how-list">
              <li>
                <span className="fl-how-num">01</span>
                <div>
                  <strong>Upload</strong>
                  <p>Click the sample tube to load FCS, LMD, or FlowJo files. Everything stays in your browser.</p>
                </div>
              </li>
              <li>
                <span className="fl-how-num">02</span>
                <div>
                  <strong>Run</strong>
                  <p>Particles pass the virtual 488 nm laser as real parsing loads your events, compensation, and scales.</p>
                </div>
              </li>
              <li>
                <span className="fl-how-num">03</span>
                <div>
                  <strong>Analyse</strong>
                  <p>Gate populations interactively, inspect statistics, and export crisp plots without clutter.</p>
                </div>
              </li>
            </ol>
            <div className="fl-how-foot">
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setPanel(null);
                  newWith(actions.openFcs)();
                }}
              >
                Upload sample
              </button>
              <button type="button" className="fl-text-btn" onClick={actions.about}>
                About &amp; licenses
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
