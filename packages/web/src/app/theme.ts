// Theme and motion (DESIGN §3.1, §3.10): `<html data-theme="light|dark">` forces a theme (absent = follow
// the system through color-scheme: light dark), `<html data-motion="reduce|full">` overrides the system's
// reduced-motion setting. The values come from EditorPrefs.theme / .motion once signed in; the last ones
// are remembered in localStorage so the next page load starts in the right theme before the session
// arrives (and on the login page).

import type { EditorPrefs } from '@labtex/shared';

export type Appearance = Pick<EditorPrefs, 'theme' | 'motion'>;

export const APPEARANCE_KEY = 'lt.appearance';
const DEFAULT: Appearance = { theme: 'system', motion: 'system' };

export function readStoredAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return DEFAULT;
    const v = JSON.parse(raw) as Partial<Appearance>;
    return {
      theme: v.theme === 'light' || v.theme === 'dark' ? v.theme : 'system',
      motion: v.motion === 'reduce' || v.motion === 'full' ? v.motion : 'system',
    };
  } catch {
    return DEFAULT;
  }
}

/**
 * Applies the appearance to the root element and remembers it. A theme change switches instantly, with
 * every transition disabled for that frame (DESIGN §3.10), so colours do not animate between themes.
 */
export function applyAppearance(a: Appearance, root: HTMLElement = document.documentElement): void {
  const theme = a.theme === 'system' ? null : a.theme;
  if (root.getAttribute('data-theme') !== theme) {
    root.setAttribute('data-theme-switching', '');
    if (theme) root.setAttribute('data-theme', theme);
    else root.removeAttribute('data-theme');
    const done = () => root.removeAttribute('data-theme-switching');
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(done));
    else done();
  }
  if (a.motion === 'system') root.removeAttribute('data-motion');
  else root.setAttribute('data-motion', a.motion);
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ theme: a.theme, motion: a.motion }));
  } catch {
    // storage unavailable: the next load starts with the system theme, then the session corrects it
  }
}

/** At start-up, before the first render. */
export function applyStoredAppearance(): void {
  applyAppearance(readStoredAppearance());
}

/** The theme in effect right now (resolving 'system' through the media query). */
export function effectiveTheme(root: HTMLElement = document.documentElement): 'light' | 'dark' {
  const forced = root.getAttribute('data-theme');
  if (forced === 'light' || forced === 'dark') return forced;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
