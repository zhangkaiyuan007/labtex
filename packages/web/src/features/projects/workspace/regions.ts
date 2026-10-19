// Keyboard regions of the paper workspace (DESIGN §6.2): F6 / Shift+F6 move the focus through 顶栏 → rail →
// 文件面板 → 编辑器 → PDF 工具栏 → 讨论栏 (the ones not on screen are skipped), and the skip link "跳到编辑器"
// opens the page. The same scheme as the channel shell's (channels/shell/shortcuts.tsx), with the
// workspace's own regions; the editor region is CodeMirror's content element, so landing there puts the
// focus in the text at the cursor it had.

/** The regions F6 cycles through, in screen order. */
export const WS_REGION_SELECTORS = [
  '.lt-ws-top',
  '.lt-ws-rail',
  '.lt-ws-railpanel',
  '[data-testid="workspace-editor"] .cm-content',
  '.lt-pdf-toolbar',
  '.lt-ws-chat',
] as const;

const EDITOR_SELECTOR = '[data-testid="workspace-editor"] .cm-content';

/** On screen: not display:none / visibility:hidden itself, and (where supported) not inside a hidden ancestor. */
function visible(el: HTMLElement): boolean {
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  return typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0;
}

/** The regions on screen, in WS_REGION_SELECTORS order (each selector's first visible match). */
export function workspaceRegions(root: ParentNode = document): HTMLElement[] {
  return WS_REGION_SELECTORS.flatMap(sel => {
    const el = [...root.querySelectorAll<HTMLElement>(sel)].find(visible);
    return el ? [el] : [];
  });
}

function focusEl(el: HTMLElement): void {
  if (!el.matches('input, textarea, [tabindex], a[href], button, [contenteditable="true"]')) el.tabIndex = -1;
  el.focus({ preventScroll: true });
}

/** Moves the focus to the next (or previous) region from the one holding it; returns the focused region. */
export function focusWorkspaceRegion(back: boolean, root: ParentNode = document): HTMLElement | null {
  const regions = workspaceRegions(root);
  if (regions.length === 0) return null;
  const active = document.activeElement;
  const at = regions.findIndex(r => r === active || r.contains(active));
  const next = regions[at < 0 ? (back ? regions.length - 1 : 0) : (at + (back ? regions.length - 1 : 1)) % regions.length]!;
  focusEl(next);
  return next;
}

/** "跳到编辑器": the editor's text, or the first region on screen when the editor is not shown (仅 PDF). */
export function focusEditor(root: ParentNode = document): boolean {
  const editor = [...root.querySelectorAll<HTMLElement>(EDITOR_SELECTOR)].find(visible);
  if (editor) {
    focusEl(editor);
    return true;
  }
  return focusWorkspaceRegion(false, root) !== null;
}
