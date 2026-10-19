// Menu (DESIGN §4.0): 4px padding, radius 8, float surface; items 32 high, 13/18, 16px icon with an 8px
// gap, shortcut right-aligned in 12/16 --lt-text-3; danger items in --lt-danger; separators 1px with 4px
// above and below. An item with a `description` is two lines (the role pickers of DESIGN §2.8, §2.12):
// the label in 13/18 500 and the description in 12/16 --lt-text-3, at least 32 high.
// A `label` entry titles the items after it (up to the next label or separator): they form a
// role="group" named by it.
// WAI-ARIA menu button: the trigger opens it with click, Enter, Space or ↓ (↑ = last item); ↑ ↓ Home End
// move, letters jump, Enter / Space choose, Escape closes and returns focus, Tab closes and moves on
// from the trigger (the menu is portaled away, so focus goes back to the trigger first and the browser's
// Tab continues from there). Choosing an item closes the menu first, then runs it. The menu is named by
// `label`, else by its trigger.

import { Check } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { Portal, useFloatingPosition, useLayer, usePresence, type Placement, type VirtualElement } from './floating.tsx';
import './floating.css';
import { cx, withTriggerProps } from './internal.ts';
import './Menu.css';
import { formatShortcut } from './shortcut.ts';

export type MenuEntry =
  | {
      type?: 'item';
      id: string;
      label: ReactNode;
      icon?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      /** Second line under the label (12/16, --lt-text-3), e.g. what a role allows. */
      description?: ReactNode;
      /** A checkable item (menuitemcheckbox); shows a check mark in the icon slot when true. */
      checked?: boolean;
      testId?: string;
      onSelect: () => void;
    }
  | { type: 'separator'; id?: string }
  | { type: 'label'; id?: string; label: ReactNode };

type ItemEntry = Extract<MenuEntry, { onSelect: () => void }>;
const isItem = (e: MenuEntry): e is ItemEntry => e.type === undefined || e.type === 'item';

export interface MenuProps {
  items: readonly MenuEntry[];
  /** Trigger element; optional in controlled mode with `anchor` (context menus). */
  children?: ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  anchor?: Element | VirtualElement | null;
  placement?: Placement;
  offset?: number;
  /** Accessible name of the menu; defaults to the trigger (aria-labelledby). */
  label?: string;
  width?: number;
  className?: string;
}

type OpenFocus = 'first' | 'last' | 'menu';

export function Menu({ items, children, open: openProp, onOpenChange, anchor, placement = 'bottom-start', offset = 4, label, width, className }: MenuProps) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const openFocus = useRef<OpenFocus>('menu');
  const setOpen = (v: boolean, focus: OpenFocus = 'menu') => {
    openFocus.current = focus;
    if (openProp === undefined) setOpenState(v);
    onOpenChange?.(v);
  };

  const id = useId();
  const triggerId = `${id}-trigger`;
  const { mounted, state } = usePresence(open, '--lt-dur-fast', 150);
  const { setTrigger, setFloating, floatingStyles, trigger: triggerEl, floating: floatingEl } = useFloatingPosition({ open: mounted, placement, offset, anchor, fitHeight: true });
  const list = useRef<HTMLDivElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [active, setActive] = useState(-1);

  const enabled = items.map((e, i) => (isItem(e) && !e.disabled ? i : -1)).filter(i => i !== -1);

  const restoreFocus = () => {
    const target = returnTo.current;
    returnTo.current = null;
    target?.focus();
  };
  const close = (refocus = true) => {
    if (refocus) restoreFocus();
    setOpen(false);
  };

  useLayer(open, {
    elements: () => [floatingEl.current, triggerEl.current],
    onEscape: () => close(),
    onOutside: () => close(false),
  });

  // On open: remember where focus was, then focus the first / last item or the menu itself.
  useEffect(() => {
    if (!open) {
      setActive(-1);
      return;
    }
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = openFocus.current === 'first' ? enabled[0] : openFocus.current === 'last' ? enabled.at(-1) : undefined;
    setActive(target ?? -1);
    if (target === undefined) list.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on the open transition
  }, [open]);

  // Keep DOM focus on the active item.
  useEffect(() => {
    if (!open || active < 0) return;
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.focus();
  }, [open, active]);

  const choose = (e: ItemEntry) => {
    if (e.disabled) return;
    close();
    e.onSelect();
  };

  const move = (dir: 1 | -1) => {
    if (enabled.length === 0) return;
    const pos = enabled.indexOf(active);
    const next = pos === -1 ? (dir === 1 ? 0 : enabled.length - 1) : (pos + dir + enabled.length) % enabled.length;
    setActive(enabled[next]!);
  };

  const onListKey = (e: KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); return;
      case 'ArrowUp': e.preventDefault(); move(-1); return;
      case 'Home': e.preventDefault(); setActive(enabled[0] ?? -1); return;
      case 'End': e.preventDefault(); setActive(enabled.at(-1) ?? -1); return;
      // No preventDefault: with focus back on the trigger, the browser's Tab moves to what follows it
      // (and a surrounding Dialog's focus trap still applies).
      case 'Tab': close(); return;
      default: break;
    }
    // Typeahead: jump to the next item whose text starts with the typed character.
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && /\S/.test(e.key)) {
      const nodes = [...(list.current?.querySelectorAll<HTMLElement>('[data-index]') ?? [])];
      const start = Math.max(0, nodes.findIndex(n => Number(n.dataset.index) === active) + 1);
      const ordered = [...nodes.slice(start), ...nodes.slice(0, start)];
      const hit = ordered.find(n => n.getAttribute('aria-disabled') !== 'true' && n.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase()));
      if (hit) setActive(Number(hit.dataset.index));
    }
  };

  const trigger =
    children &&
    withTriggerProps(children, {
      ref: setTrigger,
      id: (children.props as { id?: string }).id ?? triggerId,
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-controls': open ? id : undefined,
      onClick: () => (open ? close(false) : setOpen(true, 'menu')),
      onKeyDown: (e: KeyboardEvent) => {
        if (open) return;
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setOpen(true, 'first');
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setOpen(true, 'last');
        }
      },
    });

  return (
    <>
      {trigger}
      {mounted && (
        <Portal>
          <div
            ref={el => {
              list.current = el;
              setFloating(el);
            }}
            id={id}
            role="menu"
            aria-label={label}
            aria-labelledby={label === undefined && children ? ((children.props as { id?: string }).id ?? triggerId) : undefined}
            tabIndex={-1}
            className={cx('lt-float', 'lt-menu', className)}
            data-state={state}
            style={{ ...floatingStyles, width }}
            onKeyDown={onListKey}
          >
            {groupEntries(items).map((g, gi) => {
              const rows = g.entries.map(({ entry: e, index: i }) => {
                if (e.type === 'separator') return <div key={e.id ?? `sep-${i}`} role="separator" className="lt-menu-sep" />;
                if (e.type === 'label') return null;
                const keys = e.shortcut ? formatShortcut(e.shortcut) : [];
                const checkable = e.checked !== undefined;
                const hasDescription = e.description !== undefined && e.description !== null;
                return (
                  <div
                    key={e.id}
                    role={checkable ? 'menuitemcheckbox' : 'menuitem'}
                    aria-checked={checkable ? e.checked : undefined}
                    aria-disabled={e.disabled || undefined}
                    tabIndex={-1}
                    data-index={i}
                    data-active={i === active || undefined}
                    data-danger={e.danger || undefined}
                    data-described={hasDescription || undefined}
                    data-testid={e.testId}
                    className="lt-menu-item"
                    onPointerMove={() => {
                      if (!e.disabled && active !== i) setActive(i);
                    }}
                    onClick={() => choose(e)}
                    onKeyDown={ev => {
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        choose(e);
                      }
                    }}
                  >
                    <span className="lt-menu-icon" aria-hidden="true">
                      {checkable ? e.checked && <Check /> : e.icon}
                    </span>
                    {hasDescription ? (
                      <span className="lt-menu-text">
                        <span className="lt-menu-title">{e.label}</span>
                        <span className="lt-menu-description">{e.description}</span>
                      </span>
                    ) : (
                      <span className="lt-menu-text">{e.label}</span>
                    )}
                    {keys.length > 0 && <span className="lt-menu-shortcut">{keys.join(' ')}</span>}
                  </div>
                );
              });
              if (!g.label) return rows;
              const labelId = `${id}-group-${gi}`;
              return (
                <div key={g.label.id ?? `group-${gi}`} role="group" aria-labelledby={labelId}>
                  <div id={labelId} className="lt-menu-label">
                    {g.label.label}
                  </div>
                  {rows}
                </div>
              );
            })}
          </div>
        </Portal>
      )}
    </>
  );
}

type LabelEntry = Extract<MenuEntry, { type: 'label' }>;

/**
 * Splits the entries into runs: each `label` starts a group that lasts until the next label or
 * separator; entries outside any label form unlabelled runs. Indexes stay those of `items`.
 */
function groupEntries(items: readonly MenuEntry[]): { label: LabelEntry | null; entries: { entry: MenuEntry; index: number }[] }[] {
  const groups: { label: LabelEntry | null; entries: { entry: MenuEntry; index: number }[] }[] = [];
  let current: (typeof groups)[number] | null = null;
  items.forEach((entry, index) => {
    if (entry.type === 'label') {
      current = { label: entry, entries: [] };
      groups.push(current);
      return;
    }
    if (entry.type === 'separator' && current?.label) current = null;   // the separator ends the group
    if (!current) {
      current = { label: null, entries: [] };
      groups.push(current);
    }
    current.entries.push({ entry, index });
  });
  return groups;
}
