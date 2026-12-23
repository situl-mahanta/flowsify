// Upload-run animation overlay for Flowsify.
// Shows the CytoFLEX-inspired benchtop cytometer loading a 5 mL FACS tube onto its descending
// injection (conjection) probe tube, aspirating sample particles upward, draining the meniscus,
// and filling a live mini scatter plot in exact sync with real file-loading progress.
import { useEffect } from 'react';
import { dismissUploadRun, skipUploadRun, useUploadRun } from './uploadRun';
import { fmtBytes } from './Welcome';

const LIVE_DOTS: ReadonlyArray<[number, number, number]> = [
  [124, 198, 1.5], [156, 174, 1.5], [129, 194, 1.3], [160, 169, 1.4],
  [116, 211, 1.0], [127, 201, 1.3], [153, 177, 1.3], [132, 198, 1.5],
  [163, 172, 1.3], [122, 193, 1.1], [142, 190, 0.9], [158, 177, 1.4],
  [128, 191, 1.2], [161, 167, 1.2], [135, 196, 1.3], [151, 172, 1.1],
  [120, 199, 1.0], [165, 175, 1.2], [126, 196, 1.5], [157, 171, 1.6],
  [118, 208, 0.9], [131, 200, 1.3], [162, 178, 1.2], [146, 186, 1.0],
  [127, 189, 1.1], [154, 168, 1.1], [136, 202, 1.1], [167, 172, 1.0],
  [123, 196, 1.2], [159, 174, 1.5], [115, 213, 0.9], [130, 196, 1.4],
  [155, 178, 1.2], [134, 192, 1.1], [164, 169, 1.1], [139, 182, 0.9],
  [125, 203, 1.1], [160, 173, 1.4], [148, 195, 0.9], [133, 195, 1.3],
];

export function UploadRunOverlay({ onRetry }: { onRetry: () => void }) {
  const s = useUploadRun();

  useEffect(() => {
    if (!s.active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (s.phase === 'error') dismissUploadRun();
      else skipUploadRun();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [s.active, s.phase]);

  if (!s.active) return null;

  const isErr = s.phase === 'error';
  const isDone = s.phase === 'done';
  const isRunning = s.phase === 'running' || s.phase === 'done';

  const fileFrac = s.filesTotal > 0 ? s.filesDone / s.filesTotal : 0;
  const byteFrac = s.bytesTotal > 0 ? s.bytesDone / s.bytesTotal : 0;
  const rawPct = isDone ? 1 : Math.max(byteFrac, fileFrac);
  const pct = Math.max(0, Math.min(100, Math.round(rawPct * 100)));
  const visibleDots = isErr
    ? Math.max(0, Math.round(rawPct * 6))
    : isDone
      ? LIVE_DOTS.length
      : Math.max(isRunning ? 4 : 0, Math.round(rawPct * LIVE_DOTS.length));

  // Liquid meniscus level drains smoothly inside the 5 mL FACS tube according to real load progress.
  const meniscusY = 176 + (isDone ? 30 : rawPct * 28);

  return (
    <div
      className={`up-backdrop${isErr ? ' is-error' : ''}${isDone ? ' is-done' : ''}`}
      role={isErr ? 'alertdialog' : 'dialog'}
      aria-modal="true"
      aria-label={isErr ? 'File upload failed' : 'Loading sample'}
    >
      <div className="up-card">
        <div className="up-stage">
          <svg
            className={`up-svg phase-${s.phase}`}
            viewBox="0 0 420 296"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="up-shell" x1="40" y1="36" x2="360" y2="270" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor="var(--panel, #FFFFFF)" />
                <stop offset="1" stopColor="var(--panel-alt, #ECEAE4)" />
              </linearGradient>
              <clipPath id="up-facs-clip">
                <path d="M311 142 H337 V232 A13 13 0 0 1 311 232 Z" />
              </clipPath>
              <clipPath id="up-door-clip">
                <rect x="64" y="108" width="212" height="148" rx="4" />
              </clipPath>
            </defs>

            {/* Ground shadow */}
            <ellipse cx="210" cy="276" rx="166" ry="12" fill="#141A22" opacity="0.10" />

            {/* Rubber feet */}
            <rect x="66" y="260" width="32" height="10" rx="4" fill="#2A2F36" />
            <rect x="320" y="260" width="32" height="10" rx="4" fill="#2A2F36" />

            {/* CytoFLEX-inspired benchtop chassis */}
            <rect x="42" y="42" width="336" height="220" rx="14" fill="url(#up-shell)" stroke="var(--line-strong, #CFC8BA)" strokeWidth="1.4" />
            {/* Left shoulder bevel line */}
            <line x1="64" y1="44" x2="64" y2="260" stroke="var(--line, #E4DFD5)" strokeWidth="1.2" />

            {/* Upper signature accent band + circular machined power ring */}
            <rect x="64" y="84" width="212" height="18" fill={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'} />
            <circle cx="254" cy="93" r="6.5" fill="var(--panel, #FFFFFF)" stroke="var(--line-strong, #BFC7D2)" strokeWidth="1.4" />
            <circle cx="254" cy="93" r="3.4" fill="none" stroke={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'} strokeWidth="1.5" opacity={isRunning ? 1 : 0.45} />

            {/* Lower front door with live scatter plot inset */}
            <rect x="64" y="108" width="212" height="148" rx="4" fill="var(--panel, #FFFFFF)" stroke="var(--line, #E4DFD5)" strokeWidth="1" />
            <g clipPath="url(#up-door-clip)" opacity="0.16">
              <path d="M90 256 Q165 186 276 150 L276 256 Z" fill="var(--line-strong, #9EA6B0)" />
            </g>
            <path d="M90 256 Q165 186 276 150" stroke={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'} strokeWidth="1.6" fill="none" opacity="0.65" />

            {/* Etched serif Flowsify wordmark on hood */}
            <text x="170" y="68" textAnchor="middle" fontSize="14" fontStyle="italic" fontWeight="500" fill="var(--text-2, #524F47)" fontFamily="Georgia, serif">
              Flowsify
            </text>

            {/* Compact live FSC-A × SSC-A scatter readout */}
            <g>
              <rect x="96" y="148" width="90" height="78" rx="6" fill="#FFFFFF" stroke="var(--line-strong, #C9D1DC)" strokeWidth="1.1" />
              <g stroke="#EEF1F5" strokeWidth="0.7">
                <line x1="126" y1="148" x2="126" y2="226" />
                <line x1="156" y1="148" x2="156" y2="226" />
                <line x1="96" y1="174" x2="186" y2="174" />
                <line x1="96" y1="200" x2="186" y2="200" />
              </g>
              {LIVE_DOTS.slice(0, visibleDots).map(([cx, cy, r], idx) => (
                <circle
                  key={idx}
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill={isErr ? '#B4332A' : 'var(--accent, #2B5B9E)'}
                  opacity={0.45 + (idx % 3) * 0.22}
                />
              ))}
              <text x="141" y="238" textAnchor="middle" fontSize="6.5" fontWeight="600" letterSpacing="0.5" fill="var(--text-3, #6C675E)" fontFamily="system-ui, sans-serif">
                {isErr ? 'HALTED' : isRunning ? 'ACQUIRING EVENTS' : 'STANDBY'}
              </text>
            </g>

            {/* Laser line linking injection manifold to optical interrogation dot */}
            <path d="M324 128 V116 H238 V182" stroke="var(--line-strong, #C7CFD9)" strokeWidth="2.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            {isRunning && !isErr && (
              <path
                className="up-flow-stream"
                d="M324 128 V116 H238 V182"
                stroke="var(--accent, #2B5B9E)"
                strokeWidth="2.2"
                strokeDasharray="5 6"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Right-front Recessed FACS Tube Bay */}
            <rect x="292" y="108" width="66" height="148" rx="6" fill="#1D242E" />
            {/* Stainless upper manifold block */}
            <rect x="307" y="114" width="34" height="14" rx="2" fill="#CBD3DD" />

            {/* Fine descending CONJECTION / INJECTION PROBE TUBE entering the FACS tube */}
            <line x1="324" y1="128" x2="324" y2="218" stroke="#D5DDE6" strokeWidth="2.6" strokeLinecap="round" />
            <line x1="324" y1="128" x2="324" y2="218" stroke="#FFFFFF" strokeWidth="0.9" strokeLinecap="round" opacity="0.65" />

            {/* Animated sample droplets aspirating UP inside the injection probe */}
            {isRunning && !isErr && (
              <g className="up-aspirate">
                <circle cx="324" cy="204" r="1.6" fill="#FFFFFF" />
                <circle cx="324" cy="180" r="1.4" fill="#FFFFFF" />
                <circle cx="324" cy="156" r="1.6" fill="#FFFFFF" />
              </g>
            )}

            {/* Tall slender 5 mL FACS Tube (slides UP onto the injection probe & locks!) */}
            <g className="up-tube">
              {/* Tinted liquid inside FACS tube with curved meniscus */}
              <g clipPath="url(#up-facs-clip)">
                <rect
                  x="309"
                  y={meniscusY}
                  width="30"
                  height="74"
                  fill={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'}
                  opacity="0.58"
                />
                <ellipse cx="324" cy={meniscusY} rx="13.5" ry="2.2" fill="#FFFFFF" opacity="0.58" />
                {/* Rising micro-bubbles inside the FACS tube */}
                {isRunning && !isErr && (
                  <g className="up-bubbles">
                    <circle cx="318" cy={meniscusY + 26} r="1.4" fill="#FFFFFF" opacity="0.72" />
                    <circle cx="330" cy={meniscusY + 18} r="1.1" fill="#FFFFFF" opacity="0.66" />
                    <circle cx="321" cy={meniscusY + 11} r="1.2" fill="#FFFFFF" opacity="0.68" />
                  </g>
                )}
              </g>

              {/* Polystyrene round-bottom FACS tube glass contour + rolled flange lip */}
              <path
                d="M308 140 H340 V143 H337 V232 A13 13 0 0 1 311 232 V143 H308 Z"
                fill="#FFFFFF"
                fillOpacity="0.14"
                stroke="#E4ECF5"
                strokeWidth="1.4"
              />
              {/* Crisp glossy vertical reflection streak */}
              <line x1="315" y1="149" x2="315" y2="226" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" opacity="0.48" />
              {/* Lower retention ring collar */}
              <rect
                x="307"
                y="243"
                width="34"
                height="5"
                rx="2.5"
                fill={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'}
                opacity={isRunning || isDone || isErr ? 0.95 : 0.4}
              />
            </g>

            {/* Right hood vent stripes */}
            <rect x="292" y="84" width="66" height="4" rx="2" fill={isErr ? 'var(--danger, #B4332A)' : 'var(--accent, #2B5B9E)'} opacity="0.75" />
          </svg>
        </div>

        <div className="up-body">
          <div className="up-head">
            <h2 className="up-title">{s.label || 'Loading sample…'}</h2>
            {!isErr && <span className="up-pct num">{pct}%</span>}
          </div>

          {!isErr ? (
            <>
              <div className="up-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                <div className="up-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="up-meta">
                <span className="up-file" title={s.currentFile}>
                  {s.currentFile || 'Preparing…'}
                </span>
                <span className="up-stats num">
                  {s.filesTotal > 0 ? `${Math.min(s.filesDone + (isDone ? 0 : 1), s.filesTotal)} / ${s.filesTotal} file${s.filesTotal === 1 ? '' : 's'}` : ''}
                  {s.bytesTotal > 0 ? ` · ${fmtBytes(s.bytesTotal)}` : ''}
                  {s.eventsLoaded > 0 ? ` · ${s.eventsLoaded.toLocaleString('en-US')} events` : ''}
                </span>
              </div>
              <div className="up-actions">
                <button className="btn sm" onClick={skipUploadRun}>
                  Skip
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="up-errors" role="alert">
                {s.errors.slice(0, 4).map((msg, i) => (
                  <p key={i}>{msg}</p>
                ))}
                {s.errors.length > 4 && <p>And {s.errors.length - 4} more error{s.errors.length - 4 === 1 ? '' : 's'}.</p>}
              </div>
              <div className="up-actions">
                <button className="btn" onClick={dismissUploadRun}>
                  Close
                </button>
                <button
                  className="btn primary"
                  onClick={() => {
                    dismissUploadRun();
                    onRetry();
                  }}
                >
                  Choose another file
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
