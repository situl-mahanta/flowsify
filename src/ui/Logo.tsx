// The Flowsify logo: a clean rounded cobalt tile with a stylized laminar flow stream and focal gate pulse.
// The same drawing is used as the favicon (index.html), titlebar mark, landing page mark, and About dialog.
import { useId } from 'react';

/** Legacy contour exports preserved for compatibility. */
export const LOGO_CONTOURS: [string, string][] = [
  ['M15.25,59.59 L13.24,59.56 L11.24,59.28 L9.63,58.83 L8.03,58.11 L6.65,57.18 L5.62,56.17 L4.65,54.77 L4.04,53.37 L3.66,51.76 L3.55,50.16 L3.69,48.35 L4.12,46.34 L5.78,42.33 L8.42,38.32 L10.33,36.11 L12.44,34.06 L14.65,32.23 L17.25,30.41 L21.67,28.00 L29.02,25.28 L30.69,24.28 L31.70,22.92 L33.36,18.46 L34.70,16.05 L36.78,13.64 L39.32,11.75 L42.73,10.27 L44.54,9.86 L46.55,9.70 L48.35,9.82 L49.96,10.17 L51.56,10.81 L52.97,11.71 L54.73,13.64 L55.71,16.05 L55.82,18.66 L55.13,21.27 L53.92,23.47 L52.03,25.68 L49.96,27.42 L45.73,30.29 L44.54,31.52 L43.93,32.90 L43.22,37.32 L42.31,40.33 L40.74,43.54 L38.53,46.75 L36.22,49.35 L33.71,51.69 L30.90,53.83 L27.69,55.82 L24.68,57.29 L21.47,58.48 L18.26,59.26 L15.25,59.59Z', '#1D5FD6'],
  ['M43.13,27.11 L41.13,27.25 L39.52,27.03 L38.28,26.48 L37.23,25.48 L36.42,23.87 L36.09,22.07 L36.20,20.26 L36.76,18.46 L37.66,16.85 L38.88,15.45 L40.33,14.29 L42.13,13.33 L43.94,12.76 L45.74,12.53 L47.55,12.67 L49.15,13.15 L51.06,14.45 L52.24,16.25 L52.59,18.46 L52.03,20.87 L50.64,23.07 L48.55,24.94 L45.94,26.33 L43.13,27.11Z M18.86,54.79 L15.85,54.84 L13.24,54.24 L11.13,52.97 L9.75,51.16 L9.10,48.75 L9.27,46.14 L10.21,43.34 L11.82,40.53 L14.13,37.72 L16.85,35.26 L19.86,33.21 L23.27,31.54 L26.68,30.48 L30.09,30.04 L33.10,30.24 L35.31,31.10 L36.40,32.10 L37.26,33.50 L37.78,35.11 L37.96,36.92 L37.78,38.72 L37.22,40.73 L36.32,42.73 L35.09,44.74 L33.68,46.55 L31.90,48.39 L29.89,50.09 L27.89,51.46 L25.68,52.69 L23.47,53.64 L21.07,54.38 L18.86,54.79Z', '#427CE3'],
  ['M44.14,24.48 L41.73,24.37 L40.73,23.97 L39.81,23.27 L39.14,22.27 L38.84,21.27 L38.80,20.26 L39.06,19.06 L40.25,17.05 L41.13,16.23 L42.33,15.47 L43.54,14.99 L44.94,14.73 L46.14,14.74 L47.35,15.00 L48.75,15.78 L49.77,17.05 L50.17,18.66 L49.92,20.26 L49.15,21.67 L47.75,23.03 L45.94,24.01 L44.14,24.48Z M19.86,51.57 L17.66,51.43 L15.85,50.84 L14.45,49.81 L13.62,48.55 L13.23,46.95 L13.40,44.94 L14.10,42.93 L15.42,40.73 L17.16,38.72 L19.26,36.94 L21.47,35.54 L23.87,34.46 L26.28,33.82 L28.49,33.66 L30.50,33.98 L32.10,34.77 L32.90,35.53 L33.53,36.51 L33.90,37.72 L33.99,39.12 L33.36,41.93 L31.68,44.94 L29.27,47.55 L26.28,49.64 L23.07,51.00 L19.86,51.57Z', '#79A6F0'],
];
export const LOGO_GATE = 'M33.2 13.6 L45.2 8.2 L56.6 14.6 L54.6 28.8 L38.2 31.4 Z';

/** Minimalist Flowsify mark: laminar flow streams intersecting an optical interrogation dot. */
export function LogoMark({ size, title, small }: { size?: number | string; title?: string; small?: boolean }) {
  const id = useId().replace(/:/g, '');
  const sw = small ? 5 : 4;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      <defs>
        <linearGradient id={`fls${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--accent-fill, #2b5b9e)' }} />
          <stop offset="1" style={{ stopColor: 'var(--accent-fill-hover, #1f457a)' }} />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#fls${id})`} />
      {/* Laminar flow lines converging through interrogation point */}
      <path d="M12 20 C24 20, 26 32, 32 32 C38 32, 40 20, 52 20" fill="none" stroke="#ffffff" strokeOpacity={0.92} strokeWidth={sw} strokeLinecap="round" />
      <path d="M12 44 C24 44, 26 32, 32 32 C38 32, 40 44, 52 44" fill="none" stroke="#ffffff" strokeOpacity={0.55} strokeWidth={sw} strokeLinecap="round" />
      {/* Subtle laser axis tick */}
      {!small && <line x1="32" y1="13" x2="32" y2="51" stroke="#ffffff" strokeOpacity={0.25} strokeWidth={2} strokeLinecap="round" strokeDasharray="3 4" />}
      {/* Single cell passing the laser */}
      <circle cx="32" cy="32" r={small ? 5.2 : 4.6} fill="#ffffff" />
      {!small && (
        <>
          <circle cx="18" cy="20.6" r="1.8" fill="#ffffff" fillOpacity={0.8} />
          <circle cx="46.5" cy="20.6" r="1.8" fill="#ffffff" fillOpacity={0.8} />
        </>
      )}
    </svg>
  );
}

/** The logo as an SVG document (favicon, downloads). */
export const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="fls" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#366BB5"/><stop offset="1" stop-color="#1F457A"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#fls)"/><path d="M12 20 C24 20, 26 32, 32 32 C38 32, 40 20, 52 20" fill="none" stroke="#ffffff" stroke-opacity="0.92" stroke-width="4" stroke-linecap="round"/><path d="M12 44 C24 44, 26 32, 32 32 C38 32, 40 44, 52 44" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="4" stroke-linecap="round"/><line x1="32" y1="13" x2="32" y2="51" stroke="#ffffff" stroke-opacity="0.25" stroke-width="2" stroke-linecap="round" stroke-dasharray="3 4"/><circle cx="32" cy="32" r="4.6" fill="#ffffff"/></svg>';
