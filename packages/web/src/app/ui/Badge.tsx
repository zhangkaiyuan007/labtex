// Count badge (DESIGN §4.0): 18 high, min 18 wide, 11/18 600 tabular figures. Variants: default (accent),
// muted, mention ("@"), error. Counts above 99 show "99+"; a zero count renders nothing (DESIGN §1.2:
// never show "0"). Appears with a 150 ms scale-in.

import type { ReactNode } from 'react';
import './Badge.css';
import { cx } from './internal.ts';

export type BadgeVariant = 'default' | 'muted' | 'mention' | 'error';

export interface BadgeProps {
  /** The number to show; 0, null and undefined render nothing unless `children` is given. */
  count?: number | null;
  variant?: BadgeVariant;
  /** Free content instead of a count (e.g. "@"). */
  children?: ReactNode;
  className?: string;
  /** Accessible text, e.g. "3 条未读"; the visible number alone is ambiguous. */
  label?: string;
}

export function formatCount(n: number): string {
  return n > 99 ? '99+' : String(Math.max(0, Math.floor(n)));
}

export function Badge({ count, variant = 'default', children, className, label }: BadgeProps) {
  let content: ReactNode = children;
  if (content === undefined) {
    if (variant === 'mention') content = '@';
    else if (count === undefined || count === null || count <= 0) return null;
    else content = formatCount(count);
  }
  return (
    <span className={cx('lt-badge', className)} data-variant={variant} aria-label={label} role={label ? 'img' : undefined}>
      {content}
    </span>
  );
}
