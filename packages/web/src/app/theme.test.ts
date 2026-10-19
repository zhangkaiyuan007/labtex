import { afterEach, describe, expect, it } from 'vitest';
import { APPEARANCE_KEY, applyAppearance, applyStoredAppearance, effectiveTheme, readStoredAppearance } from './theme.ts';

const root = document.documentElement;

afterEach(() => {
  localStorage.clear();
  root.removeAttribute('data-theme');
  root.removeAttribute('data-motion');
});

describe('appearance', () => {
  it('writes data-theme / data-motion and removes them for "system"', () => {
    applyAppearance({ theme: 'dark', motion: 'reduce' });
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.getAttribute('data-motion')).toBe('reduce');
    expect(effectiveTheme()).toBe('dark');
    applyAppearance({ theme: 'system', motion: 'system' });
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(root.hasAttribute('data-motion')).toBe(false);
  });

  it('remembers the last appearance for the next load', () => {
    applyAppearance({ theme: 'light', motion: 'full' });
    expect(readStoredAppearance()).toEqual({ theme: 'light', motion: 'full' });
    root.removeAttribute('data-theme');
    applyStoredAppearance();
    expect(root.getAttribute('data-theme')).toBe('light');
  });

  it('falls back to system for missing or bad stored values', () => {
    expect(readStoredAppearance()).toEqual({ theme: 'system', motion: 'system' });
    localStorage.setItem(APPEARANCE_KEY, '{"theme":"neon","motion":5}');
    expect(readStoredAppearance()).toEqual({ theme: 'system', motion: 'system' });
    localStorage.setItem(APPEARANCE_KEY, 'not json');
    expect(readStoredAppearance()).toEqual({ theme: 'system', motion: 'system' });
  });

  it('disables transitions for the switching frame', () => {
    applyAppearance({ theme: 'dark', motion: 'system' });
    expect(root.hasAttribute('data-theme-switching')).toBe(true);
  });
});
