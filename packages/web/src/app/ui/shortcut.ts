// Keyboard shortcut labels for tooltips and menus (DESIGN §6.3: Mod = Ctrl on Windows/Linux, ⌘ on macOS).

const MAC_KEYS: Record<string, string> = { Mod: '⌘', Cmd: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Enter: '↩' };
const PC_KEYS: Record<string, string> = { Mod: 'Ctrl', Cmd: 'Ctrl' };
const COMMON: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Space: '空格',
};

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? '';
  return /mac|iphone|ipad/i.test(platform);
}

/**
 * 'Shift+Mod+Enter' → ['Shift', 'Ctrl', 'Enter'] (or ['⇧', '⌘', '↩'] on macOS): one string per keycap.
 * A literal '+' key is written as 'Mod++' or 'Mod+Plus'.
 */
export function formatShortcut(shortcut: string, mac: boolean = isMacPlatform()): string[] {
  const parts = shortcut.endsWith('++') ? [...shortcut.slice(0, -2).split('+'), '+'] : shortcut.split('+');
  return parts.filter(p => p !== '').map(p => {
    const key = p === 'Plus' ? '+' : p;
    return (mac ? MAC_KEYS[key] : PC_KEYS[key]) ?? COMMON[key] ?? (key.length === 1 ? key.toUpperCase() : key);
  });
}
