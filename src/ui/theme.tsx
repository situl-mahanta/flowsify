// Flowsify five-theme system: Ivory (default), Sage, Lavender Mist, Ocean, and Midnight.
// Persists the user's choice in localStorage and applies CSS variables before first paint.
import { create } from 'zustand';

export type ThemeId = 'ivory' | 'sage' | 'lavender' | 'ocean' | 'midnight';

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  scheme: 'light' | 'dark';
  /** Surface swatch shown inside the circular picker dot. */
  swatch: string;
  /** Accent dot / ring tint matching the theme palette. */
  accent: string;
  /** Background hex used by WebGL 3D studio lighting and backdrop. */
  studioBg: string;
  /** Soft ground shadow tint matching the canvas mood. */
  floorColor: string;
  /** Outer subtle border so pale swatches remain visible on light surfaces. */
  border: string;
}

export const THEMES: readonly ThemeMeta[] = [
  {
    id: 'ivory',
    label: 'Ivory',
    scheme: 'light',
    swatch: '#FAF8F4',
    accent: '#2B5B9E',
    studioBg: '#FAF8F4',
    floorColor: '#EDE9E1',
    border: '#D6D0C4',
  },
  {
    id: 'sage',
    label: 'Sage',
    scheme: 'light',
    swatch: '#EAF2EC',
    accent: '#2F6F55',
    studioBg: '#F4F7F4',
    floorColor: '#E3EAE4',
    border: '#C4D4C8',
  },
  {
    id: 'lavender',
    label: 'Lavender Mist',
    scheme: 'light',
    swatch: '#EFEBF8',
    accent: '#5E4FA2',
    studioBg: '#F6F4FA',
    floorColor: '#E8E3F2',
    border: '#D0C7E3',
  },
  {
    id: 'ocean',
    label: 'Ocean',
    scheme: 'light',
    swatch: '#E6F1F7',
    accent: '#0E7490',
    studioBg: '#F2F7FA',
    floorColor: '#DFECF2',
    border: '#BDD4E0',
  },
  {
    id: 'midnight',
    label: 'Midnight',
    scheme: 'dark',
    swatch: '#141B24',
    accent: '#68A8F0',
    studioBg: '#0F141B',
    floorColor: '#19222E',
    border: '#324155',
  },
] as const;

export const DEFAULT_THEME: ThemeId = 'ivory';
const THEME_KEY = 'fs-theme';
const LEGACY_THEME_KEY = 'fc-theme';

export function isThemeId(value: string | null | undefined): value is ThemeId {
  return value === 'ivory' || value === 'sage' || value === 'lavender' || value === 'ocean' || value === 'midnight';
}

export function themeMetaOf(id: ThemeId): ThemeMeta {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

export function readSavedTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (isThemeId(saved)) return saved;
    const legacy = localStorage.getItem(LEGACY_THEME_KEY);
    if (legacy === 'dark') return 'midnight';
    if (legacy === 'light') return 'ivory';
  } catch {
    /* storage unavailable: fall back to Ivory */
  }
  return DEFAULT_THEME;
}

function writeDomTheme(id: ThemeId) {
  if (typeof document === 'undefined') return;
  const meta = themeMetaOf(id);
  document.documentElement.dataset.theme = id;
  document.documentElement.dataset.scheme = meta.scheme;
}

interface ThemeState {
  theme: ThemeId;
  setTheme: (id: ThemeId) => void;
}

export const useThemeStore = create<ThemeState>((set) => ({
  theme: DEFAULT_THEME,
  setTheme: (id) => {
    writeDomTheme(id);
    try {
      localStorage.setItem(THEME_KEY, id);
      localStorage.setItem(LEGACY_THEME_KEY, themeMetaOf(id).scheme);
    } catch {
      /* ignore unavailable storage */
    }
    set({ theme: id });
  },
}));

/** Call once before React renders so the saved theme applies with zero flash. */
export function initTheme(): ThemeId {
  const id = readSavedTheme();
  writeDomTheme(id);
  useThemeStore.setState({ theme: id });
  return id;
}

export function useTheme() {
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  return { theme, meta: themeMetaOf(theme), setTheme };
}

/** Minimalist 5-swatch theme switcher shared across Home and Analysis views. */
export function ThemeSwitcher({
  compact = false,
  showLabel = false,
  className = '',
}: {
  compact?: boolean;
  showLabel?: boolean;
  className?: string;
}) {
  const { theme, meta, setTheme } = useTheme();
  return (
    <div
      className={`theme-switcher${compact ? ' compact' : ''}${className ? ` ${className}` : ''}`}
      role="radiogroup"
      aria-label="Color theme"
      title={`Theme: ${meta.label}`}
    >
      {showLabel && <span className="theme-switcher-label">{meta.label}</span>}
      <div className="theme-swatches">
        {THEMES.map((t) => {
          const active = t.id === theme;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={`${t.label} theme`}
              title={t.label}
              className={`theme-swatch${active ? ' active' : ''}`}
              onClick={() => setTheme(t.id)}
              style={{
                ['--sw-bg' as string]: t.swatch,
                ['--sw-accent' as string]: t.accent,
                ['--sw-border' as string]: t.border,
              }}
            >
              <span className="theme-swatch-dot" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
