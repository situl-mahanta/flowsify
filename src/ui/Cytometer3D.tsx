// True CSS-3D volumetric benchtop flow cytometer for Flowsify.
// Zero extra dependencies, razor-sharp at any DPI, genuine multi-face depth & interior optical parallax.
// Rotates and glides smoothly along a 3D half-circle orbit tied to scroll progress.
import type { CSSProperties } from 'react';

export interface Cytometer3DProps {
  /** 0 = right, 0.5 = front-center closer apex, 1 = left (reversible on scroll up) */
  activeStep?: 0 | 1 | 2 | 3;
  /** Y rotation in degrees for dynamic face shading accents */
  yawDeg?: number;
  /** Optional wrapper transform style */
  style?: CSSProperties;
  className?: string;
}

const SCREEN_DOTS: ReadonlyArray<[number, number, number, string]> = [
  // Population A
  [18, 56, 1.8, '#1D5FD6'], [23, 51, 1.6, '#1D5FD6'], [26, 58, 2.0, '#1D5FD6'],
  [21, 61, 1.5, '#1D5FD6'], [29, 54, 1.8, '#1D5FD6'], [25, 48, 1.5, '#4E84E4'],
  [31, 60, 1.6, '#4E84E4'], [16, 53, 1.3, '#79A6F0'], [27, 46, 1.4, '#4E84E4'],
  [24, 54, 2.0, '#174FB5'], [20, 57, 1.7, '#1D5FD6'], [28, 56, 1.5, '#79A6F0'],
  // Population B (gated)
  [54, 26, 1.8, '#1D5FD6'], [58, 21, 1.7, '#1D5FD6'], [61, 29, 2.0, '#1D5FD6'],
  [56, 32, 1.6, '#1D5FD6'], [64, 24, 1.6, '#4E84E4'], [60, 18, 1.5, '#4E84E4'],
  [66, 30, 1.6, '#4E84E4'], [52, 28, 1.4, '#79A6F0'], [59, 25, 2.1, '#174FB5'],
  [62, 24, 1.8, '#174FB5'], [57, 25, 1.6, '#1D5FD6'], [65, 20, 1.3, '#79A6F0'],
  // Sparse debris
  [10, 72, 1.2, '#9BA8BA'], [14, 70, 1.2, '#9BA8BA'], [38, 66, 1.2, '#9BA8BA'],
  [44, 42, 1.2, '#79A6F0'], [41, 46, 1.1, '#9BA8BA'], [72, 36, 1.1, '#9BA8BA'],
];

/** Small 3D fluidics bottle mounted on top of the cytometer deck. */
function Bottle3D({ x, y, w, d, h, liquidColor, liquidFill }: { x: number; y: number; w: number; d: number; h: number; liquidColor: string; liquidFill: string }) {
  const hw = w / 2;
  const hd = d / 2;
  return (
    <div
      className="c3d-bottle"
      style={{
        width: w,
        height: d,
        transform: `translate3d(${x}px, ${y}px, 0)`,
      }}
    >
      {/* Front */}
      <div className="c3d-bf c3d-bf-front" style={{ width: w, height: h, transform: `translate(-50%, -50%) rotateX(-90deg) translateZ(${hd}px) translateY(${-h / 2}px)` }}>
        <div className="c3d-liquid" style={{ height: liquidFill, background: liquidColor }} />
      </div>
      {/* Back */}
      <div className="c3d-bf c3d-bf-back" style={{ width: w, height: h, transform: `translate(-50%, -50%) rotateX(-90deg) rotateY(180deg) translateZ(${hd}px) translateY(${-h / 2}px)` }}>
        <div className="c3d-liquid" style={{ height: liquidFill, background: liquidColor }} />
      </div>
      {/* Left */}
      <div className="c3d-bf c3d-bf-side" style={{ width: d, height: h, transform: `translate(-50%, -50%) rotateX(-90deg) rotateY(-90deg) translateZ(${hw}px) translateY(${-h / 2}px)` }}>
        <div className="c3d-liquid" style={{ height: liquidFill, background: liquidColor }} />
      </div>
      {/* Right */}
      <div className="c3d-bf c3d-bf-side" style={{ width: d, height: h, transform: `translate(-50%, -50%) rotateX(-90deg) rotateY(90deg) translateZ(${hw}px) translateY(${-h / 2}px)` }}>
        <div className="c3d-liquid" style={{ height: liquidFill, background: liquidColor }} />
      </div>
      {/* Top cap surface */}
      <div className="c3d-bf c3d-bf-top" style={{ width: w, height: d, transform: `translate(-50%, -50%) translateZ(${h}px)` }}>
        <div className="c3d-cap" />
      </div>
    </div>
  );
}

export function Cytometer3D({ activeStep = 0, yawDeg = -22, style, className }: Cytometer3DProps) {
  const hiTube = activeStep === 1;
  const hiOptics = activeStep === 2;
  const hiScreen = activeStep === 3;

  // Dynamic directional light tint shifts subtly as the chassis turns along the 3D orbit
  const rightShade = Math.max(0.02, Math.min(0.14, 0.06 - yawDeg * 0.002));
  const leftShade = Math.max(0.02, Math.min(0.14, 0.06 + yawDeg * 0.002));

  return (
    <div className={`c3d-rig${className ? ` ${className}` : ''}`} style={style} role="img" aria-label="3D benchtop flow cytometer showing the sample tube bay, optical flow cell chamber, 488 nm laser, and scatter plot display">
      {/* Recessed interior optical back-wall (creates true 3D parallax behind the front glass window) */}
      <div className={`c3d-inner-chamber${hiOptics ? ' is-active' : ''}`}>
        <svg viewBox="0 0 116 122" fill="none" className="c3d-optics-svg" aria-hidden="true">
          <g stroke="#CFD9E8" strokeWidth="0.7" strokeDasharray="3 3" opacity="0.75">
            <line x1="58" y1="8" x2="58" y2="114" />
            <line x1="8" y1="62" x2="108" y2="62" />
          </g>
          {/* Quartz flow cell cuvette */}
          <rect x="46" y="24" width="24" height="72" rx="4" fill="#FFFFFF" fillOpacity="0.9" stroke="#A7BBD9" strokeWidth="1.2" />
          <path d="M51 26 L56 48 V94 M65 26 L60 48 V94" stroke="#99BDF2" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="58" y1="26" x2="58" y2="94" stroke="#1D5FD6" strokeWidth="1.6" strokeOpacity={hiOptics ? 1 : 0.7} />
          <circle cx="58" cy="39" r="2.2" fill="#1D5FD6" opacity="0.82" />
          <circle cx="58" cy="50" r="2.3" fill="#1D5FD6" opacity="0.92" />
          <circle cx="58" cy="74" r="2.1" fill="#4E84E4" opacity="0.78" />
          <circle cx="58" cy="86" r="2.0" fill="#4E84E4" opacity="0.62" />
          {/* Laser housing */}
          <rect x="6" y="54" width="18" height="16" rx="3" fill="#1B2636" />
          <rect x="24" y="58" width="4" height="8" rx="1" fill="#4A5D78" />
          <ellipse cx="35" cy="62" rx="2.5" ry="9" fill="#DCE8FA" stroke="#7AA5EC" strokeWidth="1" />
          {/* Coherent 488nm beam */}
          <line x1="28" y1="62" x2="96" y2="62" stroke="#1D5FD6" strokeWidth={hiOptics ? 2.8 : 2.1} strokeOpacity={hiOptics ? 0.95 : 0.72} />
          <circle cx="58" cy="62" r={hiOptics ? 6 : 4.5} fill="#1D5FD6" opacity={hiOptics ? 0.34 : 0.2} />
          <circle cx="58" cy="62" r="2.6" fill="#FFFFFF" stroke="#1D5FD6" strokeWidth="1.5" />
          {/* FSC / SSC detectors */}
          <path d="M90 54 L99 50 V74 L90 70 Z" fill="#FFFFFF" stroke="#A7BBD9" strokeWidth="1.2" />
          <rect x="99" y="52" width="11" height="20" rx="2" fill="#E3EAF4" stroke="#B6C3D4" strokeWidth="1" />
          <rect x="47" y="102" width="22" height="10" rx="2" fill="#E3EAF4" stroke="#B6C3D4" strokeWidth="1" />
          <line x1="58" y1="64" x2="58" y2="102" stroke="#1D5FD6" strokeWidth="1.1" strokeDasharray="2 3" opacity={hiOptics ? 0.85 : 0.45} />
          {/* Angled dichroic */}
          <line x1="78" y1="22" x2="94" y2="38" stroke="#7AA5EC" strokeWidth="2.2" strokeLinecap="round" />
          <line x1="58" y1="62" x2="86" y2="30" stroke="#1D5FD6" strokeWidth="1" strokeDasharray="2 3" opacity={hiOptics ? 0.75 : 0.4} />
        </svg>
      </div>

      {/* Protruding 3D Sample Tube Assembly on front-left */}
      <div className={`c3d-tube-assembly${hiTube ? ' is-active' : ''}`}>
        <div className="c3d-tube-cap" />
        <div className="c3d-tube-body">
          <div className="c3d-tube-liquid" />
          <div className="c3d-tube-gloss" />
        </div>
        <div className="c3d-tube-collar" />
      </div>

      {/* ==================== 6 Main Chassis Faces ==================== */}
      {/* Front Face */}
      <div className="c3d-face c3d-front">
        {/* Top bezel rail */}
        <div className="c3d-front-rail">
          <span className="c3d-rail-bar" style={{ opacity: hiOptics || hiScreen ? 1 : 0.7 }} />
          <span className="c3d-rail-dot on" />
          <span className="c3d-rail-dot" />
        </div>

        <div className="c3d-front-grid">
          {/* Left: Sample introduction bay recess */}
          <div className={`c3d-bay${hiTube ? ' is-active' : ''}`}>
            <span className="c3d-micro-label">SAMPLE</span>
            <div className="c3d-sip-arm" />
            <div className="c3d-sip-needle" />
          </div>

          {/* Center: Transparent glass optical window (shows inner 3D chamber behind!) */}
          <div className={`c3d-window${hiOptics ? ' is-active' : ''}`}>
            <span className="c3d-micro-label c3d-win-label">488 nm</span>
            <span className="c3d-win-glare" />
          </div>

          {/* Right: Embedded live scatter plot screen */}
          <div className={`c3d-screen${hiScreen ? ' is-active' : ''}`}>
            <div className="c3d-screen-top">
              <span className="c3d-screen-dot" />
              <span className="c3d-screen-title">FSC / SSC</span>
              <span className="c3d-screen-live">LIVE</span>
            </div>
            <svg viewBox="0 0 84 78" fill="none" className="c3d-plot-svg" aria-hidden="true">
              <g stroke="#ECEFF4" strokeWidth="0.75">
                <line x1="21" y1="0" x2="21" y2="78" />
                <line x1="42" y1="0" x2="42" y2="78" />
                <line x1="63" y1="0" x2="63" y2="78" />
                <line x1="0" y1="26" x2="84" y2="26" />
                <line x1="0" y1="52" x2="84" y2="52" />
              </g>
              {SCREEN_DOTS.map(([cx, cy, r, fill], idx) => (
                <circle key={idx} cx={cx} cy={cy} r={r} fill={fill} opacity={hiScreen ? 0.96 : 0.82} />
              ))}
              <polygon
                points="48,14 68,12 71,36 51,38"
                fill="#1D5FD6"
                fillOpacity={hiScreen ? 0.16 : 0.09}
                stroke="#1D5FD6"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <text x="69" y="10" textAnchor="end" fontSize="6.5" fontWeight="700" fill="#1D5FD6" fontFamily="ui-monospace, monospace">
                42%
              </text>
            </svg>
            <div className="c3d-screen-hist">
              <svg viewBox="0 0 84 18" fill="none" aria-hidden="true">
                <path
                  d="M2 16 L10 15 L18 8 L24 14 L34 15 L44 9 L52 3 L60 11 L68 16 L82 16"
                  fill="#1D5FD6"
                  fillOpacity="0.18"
                  stroke="#1D5FD6"
                  strokeWidth="1.2"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
          </div>
        </div>

        {/* Lower plinth divider */}
        <div className="c3d-plinth">
          <div className="c3d-vents">
            <span />
            <span />
            <span />
            <span />
          </div>
          <span className="c3d-badge">FLOWSIFY</span>
        </div>
      </div>

      {/* Back Face */}
      <div className="c3d-face c3d-back">
        <div className="c3d-rear-grille" />
        <div className="c3d-rear-ports">
          <div className="c3d-port-box" />
          <div className="c3d-port-round" />
        </div>
      </div>

      {/* Left Side Face */}
      <div className="c3d-face c3d-left" style={{ backgroundImage: `linear-gradient(135deg, rgba(16,24,40,${leftShade.toFixed(3)}), rgba(16,24,40,${(leftShade + 0.04).toFixed(3)}))` }}>
        <div className="c3d-side-seam" />
        <div className="c3d-side-accent" />
        <div className="c3d-side-louvers">
          <span />
          <span />
          <span />
        </div>
      </div>

      {/* Right Side Face */}
      <div className="c3d-face c3d-right" style={{ backgroundImage: `linear-gradient(135deg, rgba(16,24,40,${rightShade.toFixed(3)}), rgba(16,24,40,${(rightShade + 0.04).toFixed(3)}))` }}>
        <div className="c3d-side-seam" />
        <div className="c3d-side-louvers right">
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
        <div className="c3d-serial-plate">FS-488 · BENCH</div>
      </div>

      {/* Top Deck Face (+ 3D mounted fluidics bottles!) */}
      <div className="c3d-face c3d-top">
        <div className="c3d-top-lid" />
        <div className="c3d-top-accent" />
        <Bottle3D x={42} y={40} w={42} d={38} h={34} liquidColor="linear-gradient(180deg, rgba(94,148,238,0.5), rgba(29,95,214,0.72))" liquidFill="58%" />
        <Bottle3D x={96} y={44} w={34} d={32} h={28} liquidColor="linear-gradient(180deg, rgba(182,198,220,0.45), rgba(130,152,182,0.55))" liquidFill="46%" />
      </div>

      {/* Bottom Face + machined plinth pad */}
      <div className="c3d-face c3d-bottom" />
      <div className="c3d-foot-fl" />
      <div className="c3d-foot-fr" />
      <div className="c3d-foot-bl" />
      <div className="c3d-foot-br" />
    </div>
  );
}
