// labtex's own shortcuts on the channel pages (DESIGN §6.3 "labtex 自己的"; the workspace has its own, WP3):
//   F6 / Shift+F6  move the focus to the next / previous region (DESIGN §6.2: 左栏 → 频道头 → 时间线 →
//                  输入框 → 右栏; on the home page the table stands in for the header and the timeline);
//   ?              the shortcut list of the channel pages, when the focus is not in a text field.
// The list is the "频道" table of DESIGN §6.3 plus the general keys; the editor's keys live in the workspace.
// Also here: the skip link "跳到输入框" that opens a channel view (DESIGN §6.2 跳过链接).

import { useEffect, useState, type MouseEvent } from 'react';
import { Dialog } from '../../../app/ui/Dialog.tsx';
import { formatShortcut } from '../../../app/ui/shortcut.ts';

/** The regions F6 cycles through, in screen order; the ones not on screen are skipped. */
export const REGION_SELECTORS = [
  '.lt-left', '.lt-th', '.lt-home-inner', '.lt-timeline', '[data-testid="composer"]', '.lt-right',
] as const;

/** What "跳到输入框" focuses: the composer, or what stands in its place (加入频道, 已关闭 …). */
const COMPOSER_TARGETS = ['[data-testid="composer"]', '.lt-composer-blocked button', '.lt-composer-blocked'] as const;

const GROUPS: ReadonlyArray<{ title: string; rows: ReadonlyArray<[string, string]> }> = [
  {
    title: '频道',
    rows: [
      ['上一个 / 下一个频道（话题面板打开时：话题）', 'Alt+ArrowUp / Alt+ArrowDown'],
      ['切换文件夹 tab（全部、未读、@我）', 'Ctrl+Shift+1 / Ctrl+Shift+2 / Ctrl+Shift+3'],
      ['在当前话题里搜索', 'Mod+F'],
      ['搜索全部消息', 'Mod+Shift+F'],
      ['编辑上一条消息（输入框为空时）', 'ArrowUp'],
      ['发送 / 换行', 'Enter / Shift+Enter'],
      ['取消回复、编辑、锚点；关闭浮层', 'Escape'],
      ['预览话题（不标已读）', 'Alt+单击'],
      ['打开侧栏条目的悬停卡', 'ArrowRight'],
    ],
  },
  {
    title: '通用',
    rows: [
      ['快速切换', 'Mod+K'],
      ['在大区之间跳', 'F6 / Shift+F6'],
      ['打开快捷键列表', '?'],
    ],
  },
];

function isTextField(el: Element | null): boolean {
  return !!el && (el.matches('input, textarea, select') || (el as HTMLElement).isContentEditable);
}

/** On screen: not display:none / visibility:hidden itself, and (where supported) not inside a hidden ancestor. */
function visible(el: HTMLElement): boolean {
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  return typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0;
}

/** The regions on screen, in REGION_SELECTORS order (each selector's first visible match). */
export function regionsOnScreen(root: ParentNode = document): HTMLElement[] {
  return REGION_SELECTORS.flatMap(sel => {
    const el = [...root.querySelectorAll<HTMLElement>(sel)].find(visible);
    return el ? [el] : [];
  });
}

/** Moves the focus to the next (or previous) region from the one holding it; returns the focused region. */
export function focusRegion(back: boolean, root: ParentNode = document): HTMLElement | null {
  const regions = regionsOnScreen(root);
  if (regions.length === 0) return null;
  const active = document.activeElement;
  const at = regions.findIndex(r => r === active || r.contains(active));
  const next = regions[at < 0 ? (back ? regions.length - 1 : 0) : (at + (back ? regions.length - 1 : 1)) % regions.length]!;
  if (!next.matches('input, textarea, [tabindex], a[href], button')) next.tabIndex = -1;
  next.focus({ preventScroll: true });
  return next;
}

/** Focuses the channel view's composer (or the bar that replaces it); false when there is none on screen. */
export function focusComposer(root: ParentNode = document): boolean {
  for (const sel of COMPOSER_TARGETS) {
    const el = [...root.querySelectorAll<HTMLElement>(sel)].find(visible);
    if (!el) continue;
    if (!el.matches('input, textarea, button, a[href], [tabindex]')) el.tabIndex = -1;
    el.focus();
    return true;
  }
  return false;
}

/**
 * DESIGN §6.2 跳过链接: the first focusable element of a channel view, out of sight until it has the
 * focus (shell.css .lt-skip-link). Not on the home page, which has no composer.
 */
export function SkipToComposer() {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();               // no '#' in the URL: the mobile layers read the hash
    focusComposer();
  };
  return <a className="lt-skip-link" href="#composer" onClick={onClick}>跳到输入框</a>;
}

export function ChannelShortcuts() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F6' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (focusRegion(e.shiftKey)) e.preventDefault();
        return;
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTextField(document.activeElement) && !e.defaultPrevented) {
        if (document.querySelector('[role="dialog"]')) return;               // not over another dialog
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!open) return null;
  return (
    <Dialog open onClose={() => setOpen(false)} title="快捷键" size="md">
      {GROUPS.map(g => (
        <section key={g.title} className="lt-keys-section">
          <h3 className="lt-keys-title">{g.title}</h3>
          <table className="lt-keys">
            <tbody>
              {g.rows.map(([what, keys]) => (
                <tr key={what}>
                  <td>{what}</td>
                  <td className="lt-keys-caps">
                    {keys.split(' / ').map((k, i) => (
                      <span key={k}>
                        {i > 0 && ' / '}
                        {formatShortcut(k).map((cap, j) => <kbd key={j}>{cap}</kbd>)}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </Dialog>
  );
}
