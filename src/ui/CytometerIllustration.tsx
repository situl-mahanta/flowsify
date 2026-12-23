// Clean, detailed inline SVG illustration of a benchtop flow cytometer for Flowsify.
// Used on the landing page (scroll-linked arc) and designed with distinct layers
// (tube bay, fluidics flow cell, laser optics, scatter plot display) for the upload animation.
import type { CSSProperties } from 'react';

export interface CytometerProps {
  className?: string;
  style?: CSSProperties;
  /** Highlights the relevant subsystem during scroll steps: 0=overview, 1=upload/tube, 2=run/laser+flow, 3=analyse/screen */
  activeStep?: 0 | 1 | 2 | 3;
}

const PREVIEW_DOTS: ReadonlyArray<[number, number, number, string]> = [
  // Population A (lymphocytes-like cluster)
  [272, 186, 1.4, '#1D5FD6'], [276, 182, 1.2, '#1D5FD6'], [279, 188, 1.5, '#1D5FD6'],
  [274, 191, 1.1, '#1D5FD6'], [282, 184, 1.3, '#1D5FD6'], [277, 179, 1.1, '#1D5FD6'],
  [284, 190, 1.2, '#1D5FD6'], [270, 183, 1.0, '#4E84E4'], [281, 178, 1.2, '#4E84E4'],
  [286, 185, 1.1, '#4E84E4'], [275, 185, 1.4, '#174FB5'], [279, 184, 1.5, '#174FB5'],
  [278, 187, 1.3, '#1D5FD6'], [282, 180, 1.0, '#79A6F0'], [268, 188, 0.9, '#79A6F0'],
  // Population B (upper-right stained cluster)
  [306, 160, 1.4, '#1D5FD6'], [310, 156, 1.3, '#1D5FD6'], [313, 163, 1.5, '#1D5FD6'],
  [308, 166, 1.2, '#1D5FD6'], [316, 158, 1.2, '#1D5FD6'], [312, 153, 1.1, '#4E84E4'],
  [318, 164, 1.2, '#4E84E4'], [304, 162, 1.0, '#79A6F0'], [311, 160, 1.6, '#174FB5'],
  [314, 159, 1.4, '#174FB5'], [309, 159, 1.3, '#1D5FD6'], [317, 154, 1.0, '#79A6F0'],
  [320, 160, 0.9, '#79A6F0'], [306, 155, 1.0, '#4E84E4'],
  // Sparse debris / background
  [262, 200, 0.9, '#9BA8BA'], [266, 198, 0.9, '#9BA8BA'], [264, 204, 0.8, '#9BA8BA'],
  [292, 195, 0.9, '#9BA8BA'], [298, 174, 0.9, '#79A6F0'], [294, 178, 0.8, '#9BA8BA'],
  [288, 168, 0.8, '#9BA8BA'], [300, 185, 0.8, '#9BA8BA'], [324, 172, 0.8, '#9BA8BA'],
  [269, 174, 0.8, '#9BA8BA'],
];

export function CytometerIllustration({ className, style, activeStep = 0 }: CytometerProps) {
  const hiTube = activeStep === 1;
  const hiOptics = activeStep === 2;
  const hiScreen = activeStep === 3;

  return (
    <svg
      className={className}
      style={style}
      viewBox="0 0 420 360"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Illustration of a benchtop flow cytometer showing the sample tube bay, hydrodynamic flow cell, laser optics, and scatter plot display"
    >
      <defs>
        <linearGradient id="cyto-body" x1="40" y1="60" x2="380" y2="300" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="0.55" stopColor="#F5F7FA" />
          <stop offset="1" stopColor="#EAEEF4" />
        </linearGradient>
        <linearGradient id="cyto-top" x1="60" y1="54" x2="360" y2="96" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#F0F3F8" />
        </linearGradient>
        <linearGradient id="cyto-glass" x1="128" y1="114" x2="236" y2="250" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#F6FAFF" />
          <stop offset="1" stopColor="#E9F0FA" />
        </linearGradient>
        <linearGradient id="cyto-liquid" x1="72" y1="210" x2="72" y2="262" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#5E94EE" stopOpacity="0.45" />
          <stop offset="1" stopColor="#1D5FD6" stopOpacity="0.72" />
        </linearGradient>
        <linearGradient id="cyto-beam" x1="122" y1="184" x2="216" y2="184" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#1D5FD6" stopOpacity="0.9" />
          <stop offset="0.75" stopColor="#1D5FD6" stopOpacity="0.55" />
          <stop offset="1" stopColor="#1D5FD6" stopOpacity="0.18" />
        </linearGradient>
        <radialGradient id="cyto-shadow" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#141A22" stopOpacity="0.14" />
          <stop offset="0.7" stopColor="#141A22" stopOpacity="0.05" />
          <stop offset="1" stopColor="#141A22" stopOpacity="0" />
        </radialGradient>
        <filter id="cyto-soft-glow" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="3.2" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Soft grounding shadow */}
      <ellipse cx="212" cy="320" rx="176" ry="18" fill="url(#cyto-shadow)" />

      {/* Rubber instrument feet */}
      <rect x="64" y="302" width="38" height="11" rx="4" fill="#CBD2DC" />
      <rect x="318" y="302" width="38" height="11" rx="4" fill="#CBD2DC" />
      <rect x="68" y="302" width="30" height="4" rx="2" fill="#E2E6EC" />
      <rect x="322" y="302" width="30" height="4" rx="2" fill="#E2E6EC" />

      {/* Fluidics reservoir bottles tucked on top deck (back-left) */}
      <g opacity={hiOptics ? 1 : 0.92}>
        <rect x="76" y="42" width="44" height="36" rx="6" fill="#FFFFFF" stroke="#CBD2DC" strokeWidth="1.25" />
        <rect x="81" y="57" width="34" height="16" rx="2" fill="#DCE8FA" />
        <line x1="81" y1="57" x2="115" y2="57" stroke="#7AA5EC" strokeWidth="1" />
        <rect x="90" y="35" width="16" height="7" rx="2" fill="#E2E6EC" stroke="#B6C0CE" strokeWidth="1" />
        <rect x="130" y="48" width="34" height="30" rx="5" fill="#FFFFFF" stroke="#CBD2DC" strokeWidth="1.25" />
        <rect x="134" y="61" width="26" height="13" rx="2" fill="#EDF1F7" />
        <rect x="141" y="42" width="12" height="6" rx="2" fill="#E2E6EC" stroke="#B6C0CE" strokeWidth="1" />
        {/* Tiny cap tube connecting sheath reservoir into instrument */}
        <path d="M98 35 V28 C98 24 102 22 106 22 H174 C180 22 182 26 182 32 V72" stroke="#B8D0F5" strokeWidth="2" strokeLinecap="round" />
      </g>

      {/* Main chassis body */}
      <rect x="36" y="72" width="348" height="232" rx="18" fill="url(#cyto-body)" stroke="#CFD6E0" strokeWidth="1.5" />

      {/* Subtle top bevel deck */}
      <path d="M54 72 H366 C375.94 72 384 80.06 384 90 V94 H36 V90 C36 80.06 44.06 72 54 72 Z" fill="url(#cyto-top)" />
      <line x1="36" y1="94" x2="384" y2="94" stroke="#DCE2EA" strokeWidth="1" />

      {/* Top deck subtle accent indicator strip */}
      <rect x="278" y="81" width="58" height="4" rx="2" fill="#1D5FD6" opacity={hiOptics || hiScreen ? 0.95 : 0.72} />
      <circle cx="348" cy="83" r="2.6" fill="#1D5FD6" />
      <circle cx="358" cy="83" r="2.6" fill="#CBD2DC" />

      {/* Lower plinth divider & brushed seam */}
      <line x1="36" y1="276" x2="384" y2="276" stroke="#DCE2EA" strokeWidth="1" />
      <rect x="36" y="276" width="348" height="28" rx="0" fill="#F1F4F8" opacity="0.55" />
      <path d="M36 276 H384 V286 C384 295.94 375.94 304 366 304 H54 C44.06 304 36 295.94 36 286 V276 Z" fill="none" stroke="#CFD6E0" strokeWidth="1.5" />

      {/* Ventilation louvers on lower left */}
      <g stroke="#CBD2DC" strokeWidth="1.6" strokeLinecap="round">
        <line x1="56" y1="286" x2="88" y2="286" />
        <line x1="56" y1="292" x2="88" y2="292" />
        <line x1="98" y1="286" x2="130" y2="286" />
        <line x1="98" y1="292" x2="130" y2="292" />
      </g>
      {/* Subtle chassis wordmark */}
      <text x="360" y="294" textAnchor="end" fontSize="9.5" fontWeight="600" letterSpacing="1.6" fill="#8A96A6" fontFamily="system-ui, -apple-system, sans-serif">
        FLOWSIFY
      </text>

      {/* ============== LEFT: Sample Introduction Port / Tube Bay ============== */}
      <g id="cyto-tube-bay">
        <rect
          x="52"
          y="112"
          width="58"
          height="148"
          rx="10"
          fill={hiTube ? '#EEF4FC' : '#F2F5F9'}
          stroke={hiTube ? '#1D5FD6' : '#D4DCE6'}
          strokeWidth={hiTube ? 1.8 : 1.25}
        />
        {/* Upper needle assembly / SIP mount */}
        <rect x="66" y="118" width="30" height="14" rx="3" fill="#E2E7EE" stroke="#C5CEDB" strokeWidth="1" />
        <rect x="76" y="132" width="10" height="22" rx="1.5" fill="#CBD2DC" />
        {/* Stainless sample probe needle */}
        <line x1="81" y1="154" x2="81" y2="212" stroke="#7A8699" strokeWidth="2.2" strokeLinecap="round" />

        {/* Sample tube sitting in cradle */}
        <rect x="68" y="182" width="26" height="68" rx="12" fill="#FFFFFF" stroke={hiTube ? '#1D5FD6' : '#BCC6D4'} strokeWidth="1.4" />
        {/* Liquid inside tube */}
        <path d="M70 212 H92 V238 C92 244.07 87.07 249 81 249 C74.93 249 70 244.07 70 238 V212 Z" fill="url(#cyto-liquid)" />
        {/* Meniscus */}
        <ellipse cx="81" cy="212" rx="11" ry="2.4" fill="#89B5FA" opacity="0.6" />
        {/* Graduation ticks */}
        <g stroke="#B8C4D4" strokeWidth="1">
          <line x1="72" y1="198" x2="77" y2="198" />
          <line x1="72" y1="206" x2="76" y2="206" />
          <line x1="72" y1="222" x2="77" y2="222" />
          <line x1="72" y1="230" x2="76" y2="230" />
        </g>
        {/* Base lock collar */}
        <rect x="64" y="246" width="34" height="8" rx="3" fill={hiTube ? '#1D5FD6' : '#CFD6E0'} opacity={hiTube ? 0.9 : 1} />
        <text x="81" y="176" textAnchor="middle" fontSize="6.5" fontWeight="600" letterSpacing="0.8" fill={hiTube ? '#1D5FD6' : '#8A96A6'} fontFamily="system-ui, sans-serif">
          SAMPLE
        </text>
      </g>

      {/* Fluidic capillary line from sample bay to optical flow cell */}
      <path d="M90 140 H118 C124 140 126 132 134 132 H166 C172 132 174 136 174 142 V149" stroke="#7AA5EC" strokeWidth="2.2" strokeLinecap="round" fill="none" opacity={hiTube || hiOptics ? 1 : 0.7} />

      {/* ============== CENTER: Optical Bench & Flow Cell Window ============== */}
      <g id="cyto-optics">
        <rect
          x="124"
          y="112"
          width="114"
          height="148"
          rx="10"
          fill="url(#cyto-glass)"
          stroke={hiOptics ? '#1D5FD6' : '#CFD9E8'}
          strokeWidth={hiOptics ? 1.8 : 1.25}
        />

        {/* Subtle technical crosshairs / optical axis grid */}
        <g stroke="#CFD9E8" strokeWidth="0.75" strokeDasharray="3 3" opacity="0.7">
          <line x1="174" y1="120" x2="174" y2="252" />
          <line x1="130" y1="184" x2="232" y2="184" />
        </g>

        {/* Quartz flow cell cuvette */}
        <rect x="163" y="148" width="22" height="72" rx="4" fill="#FFFFFF" fillOpacity="0.82" stroke="#A7BBD9" strokeWidth="1.2" />
        {/* Hydrodynamic sheath stream */}
        <path d="M167 150 L172 170 V218 M181 150 L176 170 V218" stroke="#99BDF2" strokeWidth="1.2" strokeLinecap="round" />
        {/* Core laminar stream */}
        <line x1="174" y1="150" x2="174" y2="218" stroke="#1D5FD6" strokeWidth="1.4" strokeOpacity={hiOptics ? 0.95 : 0.65} />

        {/* Single-file cells flowing down */}
        <circle cx="174" cy="162" r="2.1" fill="#1D5FD6" opacity="0.75" />
        <circle cx="174" cy="173" r="2.2" fill="#1D5FD6" opacity="0.88" />
        <circle cx="174" cy="196" r="2.0" fill="#4E84E4" opacity="0.75" />
        <circle cx="174" cy="208" r="2.1" fill="#4E84E4" opacity="0.6" />

        {/* Laser diode housing (left of window) */}
        <rect x="128" y="176" width="16" height="16" rx="3" fill="#1E2B3D" />
        <rect x="144" y="180" width="4" height="8" rx="1" fill="#4A5D78" />
        {/* Focusing lens */}
        <ellipse cx="154" cy="184" rx="2.5" ry="9" fill="#DCE8FA" stroke="#7AA5EC" strokeWidth="1" />

        {/* Coherent laser beam */}
        <line
          x1="148"
          y1="184"
          x2="214"
          y2="184"
          stroke="url(#cyto-beam)"
          strokeWidth={hiOptics ? 2.6 : 2}
          filter={hiOptics ? 'url(#cyto-soft-glow)' : undefined}
        />

        {/* Interrogation point sparkle */}
        <circle cx="174" cy="184" r={hiOptics ? 4.4 : 3.6} fill="#1D5FD6" opacity={hiOptics ? 0.35 : 0.22} />
        <circle cx="174" cy="184" r="2.4" fill="#FFFFFF" stroke="#1D5FD6" strokeWidth="1.4" />

        {/* FSC forward scatter detector (right) */}
        <path d="M208 176 L216 172 V196 L208 192 Z" fill="#FFFFFF" stroke="#A7BBD9" strokeWidth="1.2" />
        <rect x="216" y="174" width="12" height="20" rx="2" fill="#E3EAF4" stroke="#B6C3D4" strokeWidth="1" />

        {/* SSC side-scatter lens & dichroic mirror (below flow cell) */}
        <path d="M167 228 H181 L178 235 H170 Z" fill="#FFFFFF" stroke="#A7BBD9" strokeWidth="1.1" />
        <line x1="174" y1="186" x2="174" y2="232" stroke="#1D5FD6" strokeWidth="1.1" strokeDasharray="2 3" opacity={hiOptics ? 0.8 : 0.45} />
        <rect x="163" y="238" width="22" height="10" rx="2" fill="#E3EAF4" stroke="#B6C3D4" strokeWidth="1" />

        {/* Dichroic angled optics hint (top right) */}
        <line x1="194" y1="142" x2="210" y2="158" stroke="#7AA5EC" strokeWidth="2" strokeLinecap="round" opacity="0.7" />
        <line x1="174" y1="184" x2="202" y2="150" stroke="#1D5FD6" strokeWidth="0.9" strokeDasharray="2 3" opacity={hiOptics ? 0.7 : 0.35} />
        <rect x="212" y="138" width="14" height="10" rx="2" fill="#E3EAF4" stroke="#B6C3D4" strokeWidth="1" />

        {/* Tiny crisp technical labels */}
        <text x="132" y="126" fontSize="6.5" fontWeight="600" letterSpacing="0.8" fill={hiOptics ? '#1D5FD6' : '#7C8A9C'} fontFamily="system-ui, sans-serif">
          488 nm LASER
        </text>
        <text x="229" y="205" textAnchor="end" fontSize="6" fontWeight="600" fill="#7C8A9C" fontFamily="system-ui, sans-serif">
          FSC
        </text>
        <text x="191" y="246" fontSize="6" fontWeight="600" fill="#7C8A9C" fontFamily="system-ui, sans-serif">
          SSC
        </text>
      </g>

      {/* ============== RIGHT: Embedded Analysis Display ============== */}
      <g id="cyto-screen">
        {/* Outer bezel */}
        <rect
          x="252"
          y="112"
          width="116"
          height="148"
          rx="10"
          fill="#FFFFFF"
          stroke={hiScreen ? '#1D5FD6' : '#CFD6E0'}
          strokeWidth={hiScreen ? 1.8 : 1.4}
        />
        {/* Header strip */}
        <rect x="260" y="120" width="100" height="16" rx="4" fill="#F4F6FA" />
        <circle cx="268" cy="128" r="2.2" fill="#1D5FD6" />
        <rect x="275" y="126.5" width="38" height="3" rx="1.5" fill="#B6C2D2" />
        <text x="354" y="130.5" textAnchor="end" fontSize="6.2" fontWeight="600" fill="#647282" fontFamily="ui-monospace, monospace">
          LIVE
        </text>

        {/* Mini scatter plot frame */}
        <rect x="260" y="143" width="100" height="72" rx="4" fill="#FAFBFD" stroke="#E2E6EC" strokeWidth="1" />
        {/* Faint plot grid */}
        <g stroke="#ECEFF4" strokeWidth="0.75">
          <line x1="285" y1="143" x2="285" y2="215" />
          <line x1="310" y1="143" x2="310" y2="215" />
          <line x1="335" y1="143" x2="335" y2="215" />
          <line x1="260" y1="167" x2="360" y2="167" />
          <line x1="260" y1="191" x2="360" y2="191" />
        </g>

        {/* Scatter plot dots */}
        <g>
          {PREVIEW_DOTS.map(([cx, cy, r, fill], idx) => (
            <circle key={idx} cx={cx} cy={cy} r={r} fill={fill} opacity={hiScreen ? 0.92 : 0.78} />
          ))}
        </g>

        {/* Clean polygon gate over population B */}
        <polygon
          points="300,150 321,148 324,167 303,170"
          fill="#1D5FD6"
          fillOpacity={hiScreen ? 0.14 : 0.08}
          stroke="#1D5FD6"
          strokeWidth={hiScreen ? 1.5 : 1.2}
          strokeLinejoin="round"
        />
        <text x="327" y="156" fontSize="6" fontWeight="600" fill="#1D5FD6" fontFamily="ui-monospace, monospace">
          42%
        </text>

        {/* Mini axis labels */}
        <text x="310" y="224" textAnchor="middle" fontSize="5.8" fontWeight="600" letterSpacing="0.6" fill="#7C8A9C" fontFamily="system-ui, sans-serif">
          FSC-A
        </text>
        <text x="256" y="179" textAnchor="middle" fontSize="5.8" fontWeight="600" letterSpacing="0.6" fill="#7C8A9C" fontFamily="system-ui, sans-serif" transform="rotate(-90 256 179)">
          SSC-A
        </text>

        {/* Bottom mini histogram bars & readout */}
        <rect x="260" y="232" width="100" height="20" rx="4" fill="#F5F7FA" />
        <path
          d="M266 248 L272 247 L278 240 L283 246 L290 247 L298 242 L305 236 L311 243 L318 248 L354 248"
          fill="#1D5FD6"
          fillOpacity="0.16"
          stroke="#1D5FD6"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}
