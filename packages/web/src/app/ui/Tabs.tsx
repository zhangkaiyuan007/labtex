// Tab row (DESIGN §4.0): 36 high; tabs 13/18 500 with padding 0 10; the selected tab is --lt-text-1 600
// with a 2px accent underline. A tablist with roving focus; panels are rendered by the caller with
// tabPanelProps(), which wires aria-controls / aria-labelledby.

import { useRef, type ReactNode } from 'react';
import { cx } from './internal.ts';
import { rovingIndex } from './roving.ts';
import './Tabs.css';

export interface TabItem<V extends string> {
  value: V;
  label: string;
  /** Trailing content such as a count <Badge>. */
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<V extends string> {
  /** Prefix of the element ids; give the matching panels tabPanelProps(idBase, value). */
  idBase: string;
  items: readonly TabItem<V>[];
  value: V;
  onChange: (value: V) => void;
  /** Accessible name of the tab list. */
  label?: string;
  className?: string;
}

const tabId = (base: string, v: string) => `${base}-tab-${v}`;
const panelId = (base: string, v: string) => `${base}-panel-${v}`;

/** Props for the panel of tab `value`. */
export function tabPanelProps(idBase: string, value: string) {
  return { id: panelId(idBase, value), role: 'tabpanel' as const, 'aria-labelledby': tabId(idBase, value), tabIndex: 0 };
}

export function Tabs<V extends string>({ idBase, items, value, onChange, label, className }: TabsProps<V>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, items.findIndex(t => t.value === value));
  return (
    <div role="tablist" aria-label={label} className={cx('lt-tabs', className)}>
      {items.map((t, i) => {
        const selected = t.value === value;
        return (
          <button
            key={t.value}
            ref={el => {
              refs.current[i] = el;
            }}
            id={tabId(idBase, t.value)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId(idBase, t.value)}
            tabIndex={i === current ? 0 : -1}
            disabled={t.disabled}
            className="lt-tab"
            onClick={() => {
              if (!selected) onChange(t.value);
            }}
            onKeyDown={e => {
              const next = rovingIndex(e, i, items.length, j => !!items[j]!.disabled);
              if (next === null) return;
              e.preventDefault();
              refs.current[next]?.focus();
              onChange(items[next]!.value);
            }}
          >
            {/* data-text reserves the semibold width, so selecting a tab does not shift the row */}
            <span className="lt-tab-label" data-text={t.label}>{t.label}</span>
            {t.badge}
          </button>
        );
      })}
    </div>
  );
}
