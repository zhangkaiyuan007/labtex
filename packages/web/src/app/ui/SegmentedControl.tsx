// SegmentedControl (DESIGN §4.0): 28 high, muted track with 2px padding, radius 8; segments radius 6,
// 13/18 500; the selected one on the surface colour with --lt-shadow-1. A radiogroup.

import { useRef, type ReactNode } from 'react';
import { cx } from './internal.ts';
import { rovingIndex } from './roving.ts';
import './SegmentedControl.css';

export interface SegmentOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  /** Accessible name when the label is an icon only. */
  ariaLabel?: string;
}

export interface SegmentedControlProps<V extends string> {
  options: readonly SegmentOption<V>[];
  value: V;
  onChange: (value: V) => void;
  /** Accessible name of the group. */
  label: string;
  /** Stretch to the container and split the width evenly (mobile tabs, DESIGN §2.10). */
  block?: boolean;
  className?: string;
}

export function SegmentedControl<V extends string>({ options, value, onChange, label, block = false, className }: SegmentedControlProps<V>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, options.findIndex(o => o.value === value));
  return (
    <div role="radiogroup" aria-label={label} className={cx('lt-segmented', className)} data-block={block || undefined}>
      {options.map((o, i) => {
        const selected = o.value === value;
        return (
          <button
            key={o.value}
            ref={el => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={o.ariaLabel}
            disabled={o.disabled}
            tabIndex={i === current ? 0 : -1}
            className="lt-segment"
            onClick={() => {
              if (!selected) onChange(o.value);
            }}
            onKeyDown={e => {
              const next = rovingIndex(e, i, options.length, j => !!options[j]!.disabled, { vertical: true });
              if (next === null) return;
              e.preventDefault();
              refs.current[next]?.focus();
              onChange(options[next]!.value);
            }}
          >
            {o.icon !== undefined && <span className="lt-segment-icon" aria-hidden="true">{o.icon}</span>}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
